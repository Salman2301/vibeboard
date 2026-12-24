// One run, start to finish, on a table it already holds: worktree setup → dev servers →
// device → git state (after the bundle is ready) → fixtures → flows → git state again
// (tainted if the tree moved) → ingest shots → flow health. Never throws: the outcome is
// written onto state.run; the service releases the lease and starts the next run.
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Ctx } from "../core/context.ts";
import { fillTemplate, now, titleFromId } from "../core/util.ts";
import type { AppConfig, VibeBoardConfig } from "../shared/config.ts";
import type { Flow, FlowRolePlan, GitState, Id, Lease, Project, Run } from "../shared/types.ts";
import { makeCustomRunner } from "./custom.ts";
import type { DevServerManager, DevServerUse } from "./devservers.ts";
import { parseFlowFile } from "./discovery.ts";
import { runFixtureHook, type FixtureData } from "./fixtures.ts";
import { skippedOutcome, type FlowJob, type FlowOutcome, type FlowRunner, type RunnerContext } from "./flowrun.ts";
import { healthOf, type FlowResult } from "./health.ts";
import { runMaestro } from "./maestro.ts";
import { makePlaywrightRunner, type StopAfter } from "./playwright.ts";
import type { ProcessAdapter } from "./procs.ts";
import { Redactor } from "./redact.ts";
import { RunLog } from "./runlog.ts";
import { queryRuns, type TableRow } from "./store.ts";
import { describeDrivers, type TableManager } from "./tables.ts";
import { slotCount } from "./stations.ts";
import type { WarmCheckouts, WarmLease } from "./warm.ts";
import type { WorktreeSetup } from "./worktree.ts";
import { flowFileAt } from "./flowstore.ts";
import { accountEnv, accountsFile, blockedFlows, listAccounts, SIGN_IN_STEP, type SignInBlock } from "./accounts.ts";
import { cleanupSignUps, signUpEnv } from "./signup.ts";
import { runFlowsRoot, vibeboardCheckout } from "./pagecheckout.ts";
import { parseConfigText } from "../board/config-file.ts";
import { cutForStop, OPEN_MAX_MS, openTarget, runOpenSession, stopAtOf, type OpenHold, type OpenTarget } from "./open.ts";
import { capturePlan, runDevices, type CapturePlan } from "./devices.ts";
import { appDevices, PRIMARY, storedDevice } from "../shared/devices.ts";
import { localEnvForCapture } from "../localenv/index.ts";
import { autoEnv, rememberSecret, secretNamedIn, type AutoEnvInput } from "../localenv/autoenv.ts";
import { asRole, AUTH_DIR_ENV, callsExpectAccess, envCanSignIn, passEnv, ROLE_ENV, rolePasses, settleVariant, targetShot, type RolePass } from "./roles.ts";

export interface StopReason {
  status: "cancelled" | "failed";
  message: string;
}

export interface ActiveRun {
  run: Run;
  /** Where the app runs and flows are read: a warm checkout synced from run.checkout, else run.checkout. */
  checkoutAt?: string;
  t3RunId: string | null;
  table: TableRow;
  lease: Lease;
  abort: AbortController;
  stopReason: StopReason | null;
  /** Process groups of this run (killed on cancel / free). */
  groups: Set<number>;
  log: RunLog | null;
  /** Free the lease when the run ends, whatever its scope (table freed, task released). */
  releaseLease: boolean;
  /** An open session's hold, once its flow is under way (Done testing ends it). */
  open: OpenHold | null;
}

export interface RunEnd {
  /** Flows not reached because the run yielded the table: queued again. */
  skipped: string[];
}

export interface ExecDeps {
  ctx: Ctx;
  procs: ProcessAdapter;
  tables: TableManager;
  devServers: DevServerManager;
  worktree: WorktreeSetup;
  warm: WarmCheckouts;
  runDir(run: Run): string;
  /** Persist and emit (throttled unless now). */
  update(state: ActiveRun, opts?: { now?: boolean }): void;
  shouldYield(state: ActiveRun): boolean;
  trackGroup(state: ActiveRun, pid: number): void;
}

const DEFAULT_TIMEOUT_MIN = 40;
const DEFAULT_RETRIES = 2;
const HEALTH_WINDOW = 12;
const DEFAULT_OPEN_IDLE_MIN = 30;
const DEFAULT_WARM_IDLE_MIN = 10;

class StepError extends Error {}

/**
 * The config a run in `checkout` uses: a thread's checkout (a station, its own worktree, a verify of a merged try)
 * reads its own valid vibeboard.config.json, so a try that fixes the start command, the install or localEnv is
 * captured with that fix. The main checkout, the owner's worktrees and explore-page worktrees use the project's.
 * The project's redact patterns always stay in force. Returns `fallback` when the checkout has no valid config of
 * its own.
 */
export function checkoutConfig(home: string, project: Project, checkout: string, fallback: VibeBoardConfig | null): VibeBoardConfig | null {
  if (checkout === project.root) return fallback;
  const kind = vibeboardCheckout(home, project.id, checkout);
  if (kind !== "warm" && kind !== "home" && kind !== "verify") return fallback;
  let text: string;
  try {
    text = readFileSync(join(checkout, "vibeboard.config.json"), "utf8");
  } catch {
    return fallback;
  }
  const read = parseConfigText(text);
  if (!read.config) return fallback;
  if (fallback && JSON.stringify(read.config) === JSON.stringify(fallback)) return fallback;
  const redact = [...new Set([...(fallback?.redact ?? []), ...(read.config.redact ?? [])])];
  return redact.length ? { ...read.config, redact } : read.config;
}

export async function executeRun(deps: ExecDeps, state: ActiveRun): Promise<RunEnd> {
  const { ctx } = deps;
  const run = state.run;
  const runDir = deps.runDir(run);
  await mkdir(runDir, { recursive: true });
  let project: Project | null = null;
  let config: VibeBoardConfig | null = null;
  let configError: string | null = null;
  try {
    project = ctx.services.projects.get(run.projectId);
    config = ctx.services.projects.config(run.projectId);
  } catch (err) {
    configError = (err as Error).message;
  }
  const own = project ? checkoutConfig(ctx.home, project, run.checkout, config) : null;
  const fromCheckout = !!own && own !== config;
  if (own) config = own;
  const redactor = new Redactor(config?.redact ?? []);
  redactor.addEnv(process.env as Record<string, string | undefined>);
  const log = new RunLog(join(runDir, "run.log"), redactor, () => deps.update(state));
  state.log = log;
  const say = (line: string) => log.line(line);
  const step = (label: string) => {
    run.progress = { ...run.progress, step: label };
    deps.update(state);
  };
  const timeoutMin = config?.run?.timeoutMin ?? DEFAULT_TIMEOUT_MIN;
  const timer = setTimeout(() => {
    if (!state.stopReason) state.stopReason = { status: "failed", message: `Timed out after ${timeoutMin} min.` };
    state.abort.abort();
  }, timeoutMin * 60_000);
  const deadline = Date.now() + timeoutMin * 60_000;
  const uses: DevServerUse[] = [];
  let fixtures: { hook: NonNullable<VibeBoardConfig["fixtures"]>["cleanup"]; data: FixtureData | null; env: Record<string, string>; cwd: string } | null = null;
  const end: RunEnd = { skipped: [] };
  let warm: WarmLease | null = null;
  /** A capture at a thread's station: the folder is busy (not switched) until the run ends. */
  let inPlace: (() => void) | null = null;
  try {
    if (!project || !config) throw new StepError(`vibeboard.config.json: ${configError ?? "unreadable"}`);
    const app = config.apps?.[run.app];
    if (!app) throw new StepError(`app "${run.app}" is no longer in vibeboard.config.json`);
    log.section(`run ${run.id}: ${app.title} (${app.runner}) on ${state.table.name}, ${run.flowIds.length} flow(s), trigger ${run.trigger}`);
    if (fromCheckout) say(`vibeboard.config.json from ${run.checkout} (the thread's version)`);
    setStatus(deps, state, "preparing");

    // Sign-in accounts: checked before anything boots. A flow whose role has nothing saved is not run
    // (and is no failure): its lane says it needs a sign-in. capture() refuses runs of only such flows.
    const accountsPath = accountsFile(ctx.home, project.id);
    let accountList: ReturnType<typeof listAccounts>;
    let accounts: ReturnType<typeof accountEnv>;
    try {
      accountList = listAccounts(config, accountsPath);
      accounts = accountEnv(config, accountsPath);
    } catch (err) {
      throw new StepError(`sign-in accounts: ${(err as Error).message}`);
    }
    for (const secret of accounts.secrets) redactor.addValue(secret);
    // A page run on the base flows reads them from the main checkout; its app runs from run.checkout.
    // A custom runner's command takes flow ids and runs in its checkout: it always reads that one's.
    let flowsRoot = app.runner === "custom" ? run.checkout : runFlowsRoot(ctx.db, run, project.root);
    if (flowsRoot !== run.checkout) say(`flows from the main checkout, app from ${run.checkout}`);
    const blocked = blockedFlows(buildJobs(ctx, project, config, app, run, flowsRoot), accountList);
    const held = run.trigger === "open" || run.trigger === "warm";
    for (const [flowId, block] of blocked) {
      say(`flow ${flowId}: not run, ${block.message}`);
      // A warm-up writes nothing to the board, not even "needs a sign-in" (the prewarm checks before it starts).
      if (run.trigger !== "warm") markNeedsSignIn(deps, project.id, flowId, block);
    }
    if (blocked.size && blocked.size === run.flowIds.length) throw new StepError(`Not run: ${[...blocked.values()][0].message}`);

    // Task and page worktrees run in a warm checkout of the project (their tree synced in, its
    // node_modules and dev servers kept), so nothing is installed into the agent's worktree. A
    // worktree page's checkout is the owner's own: without a warm checkout it is captured as it is,
    // nothing copied or installed into it.
    let at = run.checkout;
    if (run.checkout !== project.root && vibeboardCheckout(ctx.home, project.id, run.checkout) === "warm" && deps.warm.held(run.checkout)) {
      // A thread works in this station: the capture runs where its code already is. Nothing is synced or copied
      // over it; the install runs only when what it depends on changed since the last one.
      state.checkoutAt = at;
      inPlace = deps.warm.use(at);
      say(`at the thread's station ${run.checkout}: no sync`);
      step("Checking dependencies");
      const setup = await deps.worktree.ensure({
        mainRoot: project.root,
        checkout: at,
        config,
        log: say,
        signal: state.abort.signal,
        beforeInstall: async () => {
          say("stopping the station's dev servers before the install");
          await deps.devServers.stopCheckout(at);
        },
      });
      if (setup.installed || setup.copied.length) say(`station ready (${setup.installed ? "installed dependencies" : "dependencies current"}, ${setup.copied.length} file(s) copied)`);
    } else if (run.checkout !== project.root && vibeboardCheckout(ctx.home, project.id, run.checkout) === "warm") {
      // A warm-up's session runs on the warm slot its prewarm synced and installed: there, not in another slot.
      state.checkoutAt = at;
      say(`on warm checkout ${run.checkout}: no sync`);
    } else if (run.checkout !== project.root) {
      const slots = slotCount(config, safeSettings(ctx), deps.tables.rows().filter((r) => r.platform === "web").length);
      if (config.worktree?.install && slots > 0 && app.runner !== "custom") {
        step("Syncing the warm checkout");
        warm = await deps.warm.acquire({ projectId: project.id, mainRoot: project.root, source: run.checkout, prefer: forkShaOf(ctx, run), slots, log: say, signal: state.abort.signal, waitMs: 20 * 60_000 });
        if (warm) {
          at = warm.path;
          state.checkoutAt = at;
          if (flowsRoot === run.checkout) flowsRoot = at;
        } else say("every warm checkout is busy: running in the task's own worktree");
      }
      if (!warm && onOwnersWorktree(ctx, project.id, run.pageId)) say("your worktree is captured as it is: no files copied, nothing installed");
      else {
        step("Setting up the worktree");
        const setup = await deps.worktree.ensure({
          mainRoot: project.root,
          checkout: at,
          config,
          log: say,
          signal: state.abort.signal,
          beforeInstall: warm ? async () => {
            say("stopping the warm checkout's dev servers before the install");
            await deps.devServers.stopCheckout(at);
          } : undefined,
        });
        if (setup.installed || setup.copied.length) say(`worktree ready (${setup.installed ? "installed dependencies" : "dependencies current"}, ${setup.copied.length} file(s) copied)`);
      }
    } else if (app.runner !== "custom") {
      // The owner's own checkout: a fresh clone has no node_modules yet. Installs only into a gitignored one.
      step("Checking dependencies");
      const setup = await deps.worktree.ensure({ mainRoot: project.root, checkout: at, config, log: say, signal: state.abort.signal });
      if (setup.installed) say("installed dependencies in the main checkout");
    }
    checkAbort(state);

    // Captures use the local stack and it is down (a reboot, Docker restarted): start it first, or every page that
    // reads the database answers 500. One the owner stopped stays stopped (ensureStack leaves it).
    if (Object.keys(localEnvForCapture(ctx, project.id, config)).length && ctx.services.runner?.stations?.ensureStack) {
      step("Checking the local services");
      await ctx.services.runner.stations.ensureStack(project.id);
      checkAbort(state);
    }
    // The local environment (src/localenv), while it is in use: its env reaches the flows too.
    const localEnvRaw = localEnvForCapture(ctx, project.id, config);
    redactor.addEnv(localEnvRaw);
    const servers = await startServers(deps, state, project, config, app, uses, step, say);
    checkAbort(state);

    const localEnv = Object.fromEntries(Object.entries(localEnvRaw).map(([k, v]) => [k, fillTemplate(v, servers.vars)]));
    const env = { ...flowEnv(app, run, servers), ...localEnv, ...accounts.env, ...signUpEnv(ctx, project.id, run.id, say), ...productionDataEnv(ctx, project.id) };
    redactor.addEnv(env);

    await deps.tables.prepare({
      row: state.table,
      projectId: project.id,
      checkout: at,
      mainRoot: project.root,
      app,
      vars: servers.vars,
      env,
      pointedAt: servers.metroUrl ?? servers.baseUrl,
      log: say,
      step,
      signal: state.abort.signal,
      onSpawn: (pid) => deps.trackGroup(state, pid),
    });
    checkAbort(state);

    // The git state is taken now, after the dev servers report a finished bundle.
    step("Recording the git state");
    const git = await ctx.services.git.state(project.id, run.checkout);
    // An open session (or a warm-up's) stores no shots: there is nothing to anchor.
    if (!held) {
      try {
        git.anchor = await ctx.services.git.anchor(run.checkout, git, run.id);
      } catch (err) {
        say(`warning: could not anchor the git state: ${(err as Error).message}`);
      }
    }
    run.git = git;
    if (git.quality === "unknown") say("warning: git state unknown (git failed): shots are kept but cannot be trusted as versions");
    deps.update(state, { now: true });

    if (config.fixtures?.setup) {
      step("Fixtures");
      const hookEnv = { ...env, VIBEBOARD_FLOWS: run.flowIds.join("\n"), VIBEBOARD_PLATFORM: run.platform, VIBEBOARD_STAMP: String(Date.now()) };
      fixtures = { hook: config.fixtures.cleanup, data: null, env: hookEnv, cwd: at };
      const data = await runFixtureHook({ procs: deps.procs, kind: "setup", hook: config.fixtures.setup, cwd: at, runDir, env: hookEnv, redactor, log: say, signal: state.abort.signal });
      fixtures.data = data;
      if (data) Object.assign(env, data.env);
    }
    checkAbort(state);

    const jobs = buildJobs(ctx, project, config, app, run, flowsRoot);
    setStatus(deps, state, "running");
    run.progress = { flowId: jobs[0]?.flowId ?? null, flowIndex: 0, flowCount: jobs.length, step: null, stepIndex: 0, stepCount: null };
    // Playwright: the devices (all of the app's, the ones asked for, or an open session's one), hides and cut.
    const only = held ? [openTarget(ctx.db, run.id)?.device].filter((d): d is string => !!d) : runDevices(ctx.db, run.id);
    const capture = app.runner === "playwright" ? capturePlan({ config, app, localHide: localHides(ctx, project.id), only }) : undefined;
    const rc = runnerContext(deps, state, { project, app, config, runDir, checkout: flowsRoot, env, vars: servers.vars, deadline, say, capture });

    // An open session holds the app at its screen for the owner: no ingest, no flow health, no requeue,
    // and no "run failed" notification (the owner is watching its session card). A warm-up's session holds it
    // for whoever comes next, headless, until a run needs the table or nobody used it for devServers.idleMin.
    if (held) {
      const warm = run.trigger === "warm";
      const target = openTarget(ctx.db, run.id);
      if (!target) throw new StepError(`this ${warm ? "warm-up" : "open session"} does not say which screen to open`);
      if (app.runner === "custom") throw new StepError("opening a screen needs a Playwright or Maestro app");
      const openEnv = await openRoleEnv({ app, env, runDir, target, flowId: jobs[0].flowId });
      redactor.addEnv(openEnv);
      if (target.role) say(`opening ${target.screenId} as ${target.role}`);
      await runOpenSession({
        state,
        rc: { ...rc, env: openEnv, deadline: Date.now() + OPEN_MAX_MS },
        job: jobs[0],
        target,
        baseURL: servers.baseUrl,
        idleMs: (warm ? warmIdleMin(ctx) : openIdleMin(ctx)) * 60_000,
        update: (opts) => deps.update(state, opts),
        onReady: () => clearTimeout(timer),
        failureImage: (path) => (warm ? Promise.resolve(null) : failureImageUrl(ctx, project as Project, path)),
        warm,
      });
      return end;
    }

    // A scoped capture (t3.captureScope "screen"): each flow stops after its last asked screen.
    const stopAt = stopAtOf(ctx.db, run.id);
    const stops = stopAt.length ? stopNames(project, config, app, run, flowsRoot, jobs, stopAt) : new Map<string, string[]>();
    const stopAfter: StopAfter | null = app.runner === "playwright" && stops.size ? Object.fromEntries(jobs.filter((j) => stops.has(j.flowId)).map((j) => [j.file, stops.get(j.flowId) as string[]])) : null;
    const runner = pickRunner(app, servers, stopAfter);
    const outcomes: FlowOutcome[] = [];
    for (const job of jobs) if (blocked.has(job.flowId)) outcomes.push({ flowId: job.flowId, status: "blocked", files: [], failure: null, attempts: 0, retried: false });
    let runnable = jobs.filter((j) => !blocked.has(j.flowId));
    if (app.runner === "maestro" && stops.size) runnable = cutForStop(runnable, stops, runDir, say);
    // Role variants (decision 9): the flows as their primary role on every device, then each other ticked role on
    // the primary device. Only the primary runs count for flow health and the run's own status.
    const passes = runnable.length ? await runRolePasses({ deps, state, project, app, rc, runner, jobs: runnable, env, redactor, stops, say }) : { main: [], variants: [] };
    outcomes.push(...passes.main);
    const variants = passes.variants;
    end.skipped = [...new Set(outcomes.filter((o) => o.status === "skipped").map((o) => o.flowId))];

    if (config.fixtures?.verify && !state.abort.signal.aborted && outcomes.some((o) => o.status === "passed")) {
      step("Fixtures verify");
      try {
        await runFixtureHook({ procs: deps.procs, kind: "verify", hook: config.fixtures.verify, cwd: fixtures?.cwd ?? run.checkout, runDir, env: fixtures?.env ?? env, redactor, log: say, signal: state.abort.signal, setup: fixtures?.data ?? null });
      } catch (err) {
        for (const o of outcomes) {
          if (o.status !== "passed") continue;
          o.status = "failed";
          o.failure = { step: "fixtures verify", stepIndex: 0, stepCount: null, imagePath: null, message: (err as Error).message };
        }
      }
    }

    if (state.abort.signal.aborted && state.stopReason?.status === "cancelled") throw new StepError(state.stopReason.message);

    step("Checking the git state");
    const after = await ctx.services.git.state(project.id, run.checkout);
    run.treeAfter = after.tree;
    // The tree, or the app's inputs key: edits inside a submodule under the inputs are not in the tree.
    if (git.quality !== "unknown" && after.quality !== "unknown" && (after.tree !== git.tree || (after.inputs[run.app] ?? null) !== (git.inputs[run.app] ?? null))) {
      run.tainted = true;
      say("files changed during the run: its shots are kept for viewing but never become versions or tries");
    }

    await ingest(deps, state, project, git, jobs, [...outcomes, ...variants], say);
    await recordHealth(deps, state, project, app, git, jobs, outcomes, runDir, say);
    finish(state, outcomes, jobs, say, variants);
  } catch (err) {
    const reason = state.stopReason;
    run.status = reason?.status ?? "failed";
    const safeError = redactor.redact(firstLine((err as Error).message));
    run.error = reason?.message ? redactor.redact(reason.message) : safeError;
    say(`${run.status}: ${reason?.message ?? (err as Error).message}`);
    const deviceTable = state.table.platform === "ios" || state.table.platform === "android";
    if (deviceTable && !reason && /simulator|emulator|xcrun|adb|avd|boot|device/i.test((err as Error).message)) deps.tables.setHealth(state.table.id, "unhealthy", safeError);
  } finally {
    clearTimeout(timer);
    warm?.release();
    inPlace?.();
    if (fixtures?.hook) {
      try {
        await runFixtureHook({ procs: deps.procs, kind: "cleanup", hook: fixtures.hook, cwd: fixtures.cwd, runDir, env: fixtures.env, redactor, log: say, setup: fixtures.data });
      } catch (err) {
        say(`fixtures cleanup failed: ${(err as Error).message}`);
      }
    }
    if (project) await cleanupSignUps(ctx, project.id, run.id, say);
    // The signed-in sessions signIn() kept for the run's flows are live credentials: they end with it.
    await rm(join(runDir, "auth"), { recursive: true, force: true }).catch(() => {});
    for (const use of uses) use.release();
    run.finishedAt = now();
    if (run.status !== "passed" && run.status !== "failed" && run.status !== "cancelled") run.status = "failed";
    say(`== ${run.status} (${Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt ?? run.finishedAt)) / 1000)} s)`);
    await log.close();
  }
  if (run.status === "failed") notifyFailure(ctx, project, run);
  return end;
}

function safeSettings(ctx: Ctx) {
  try {
    return ctx.services.settings.get();
  } catch {
    return null;
  }
}

/** The commit a task's thread forked from: the warm slot its prewarm synced is the one its capture prefers. */
function forkShaOf(ctx: Ctx, run: Run): string | undefined {
  if (!run.taskId) return undefined;
  try {
    return ctx.services.tasks.get(run.taskId).forkSha ?? undefined;
  } catch {
    return undefined;
  }
}

/** A warm-up's session ends like an idle dev server: after settings devServers.idleMin with nobody using the table. */
function warmIdleMin(ctx: Ctx): number {
  try {
    return ctx.services.settings.get().devServers?.idleMin ?? DEFAULT_WARM_IDLE_MIN;
  } catch {
    return DEFAULT_WARM_IDLE_MIN;
  }
}

function openIdleMin(ctx: Ctx): number {
  try {
    return ctx.services.settings.get().open?.idleMinutes ?? DEFAULT_OPEN_IDLE_MIN;
  } catch {
    return DEFAULT_OPEN_IDLE_MIN;
  }
}

function setStatus(deps: ExecDeps, state: ActiveRun, status: Run["status"]): void {
  state.run.status = status;
  deps.update(state, { now: true });
}

function checkAbort(state: ActiveRun): void {
  if (state.abort.signal.aborted) throw new StepError(state.stopReason?.message ?? "Stopped.");
}

const firstLine = (text: string): string => (text.split("\n").find((l) => l.trim()) ?? text).trim().slice(0, 500);

// ------------------------------------------------------------------ dev servers

export interface Servers {
  vars: Record<string, unknown>;
  metroUrl: string | null;
  metroPort: number | null;
  baseUrl: string | null;
}

/** The services an app needs: the ones its config references (transitively), plus the web app's base service. */
export function servicesFor(config: VibeBoardConfig, appKey: string): string[] {
  const services = config.services ?? {};
  const names = Object.keys(services);
  const app = config.apps[appKey];
  const refs = (value: unknown): string[] => {
    const text = JSON.stringify(value ?? {});
    return names.filter((n) => text.includes(`services.${n}.`));
  };
  const wanted: string[] = [...refs(app)];
  const base = baseServiceOf(config, appKey);
  if (base && !wanted.includes(base)) wanted.push(base);
  const ordered: string[] = [];
  const visit = (name: string, path: string[]) => {
    if (ordered.includes(name) || path.includes(name)) return;
    for (const dep of refs(services[name])) if (dep !== name) visit(dep, [...path, name]);
    ordered.push(name);
  };
  for (const name of wanted) visit(name, []);
  return ordered;
}

export function baseServiceOf(config: VibeBoardConfig, appKey: string): string | null {
  const app = config.apps[appKey];
  const names = Object.keys(config.services ?? {});
  if (app.playwright?.service) return names.includes(app.playwright.service) ? app.playwright.service : null;
  if (app.platform !== "web") return null;
  return names[0] ?? null;
}

function bundlerName(config: VibeBoardConfig, appKey: string): string {
  const withBundler = Object.values(config.apps).filter((a) => a.bundler).length;
  return withBundler > 1 ? `metro-${appKey}` : "metro";
}

async function startServers(
  deps: ExecDeps,
  state: ActiveRun,
  project: Project,
  config: VibeBoardConfig,
  app: AppConfig,
  uses: DevServerUse[],
  step: (label: string) => void,
  say: (line: string) => void,
): Promise<Servers> {
  const run = state.run;
  return startServersAt(deps, { project, config, appKey: run.app, app, at: state.checkoutAt ?? run.checkout, runDir: deps.runDir(run), uses, step, say, signal: state.abort.signal, checkAbort: () => checkAbort(state) });
}

/** Start the dev servers an app needs on a checkout (a run's, or a warm slot's prewarm); `uses` collects what to release. */
export async function startServersAt(
  deps: Pick<ExecDeps, "ctx" | "devServers">,
  input: { project: Project; config: VibeBoardConfig; appKey: string; app: AppConfig; at: string; runDir: string; uses: DevServerUse[]; step: (label: string) => void; say: (line: string) => void; signal: AbortSignal; checkAbort: () => void },
): Promise<Servers> {
  const { project, config, app, appKey, at, uses, step, say } = input;
  const services: Record<string, { url: string; port: number }> = {};
  const vars: Record<string, unknown> = { checkout: at, runDir: input.runDir, appId: app.appId ?? "", services };
  // While the local environment is in use its env goes over each dev server's own (a change restarts them). Under
  // both: what a fresh clone lacks to boot (the env example's values, local secrets: src/localenv/autoenv.ts).
  const localEnv = localEnvForCapture(deps.ctx, project.id, config);
  const auto: AutoEnvInput = { root: project.root, dataDir: join(deps.ctx.home, "projects", project.id), seed: project.id };
  let bootEnv = autoEnv(auto);
  const withLocal = (env: Record<string, string> | undefined): Record<string, string> | undefined => (Object.keys(localEnv).length || Object.keys(bootEnv).length ? { ...bootEnv, ...env, ...localEnv } : env);
  for (const name of servicesFor(config, appKey)) {
    const svc = config.services![name];
    const checkout = svc.scope === "shared" ? project.root : at;
    step(`Starting ${name}`);
    const ensure = () =>
      deps.devServers.ensure({
        projectId: project.id,
        checkout,
        mainRoot: project.root,
        name,
        spec: { start: svc.start, cwd: svc.cwd, port: svc.port, ready: svc.ready, env: withLocal(svc.env), envFile: svc.envFile, kind: "service" },
        vars,
        log: say,
        signal: input.signal,
      });
    let use: DevServerUse;
    try {
      use = await ensure();
    } catch (err) {
      // "APP_SECRET must be set": any long random value does for a local run. Remember one and start once more.
      const key = secretNamedIn((err as Error).message);
      if (!key || svc.env?.[key] || localEnv[key] || !rememberSecret(auto, key)) throw err;
      say(`${name} needs ${key}: using a generated local value (kept for this project), starting again`);
      bootEnv = autoEnv(auto);
      use = await ensure();
    }
    uses.push(use);
    services[name] = { url: use.url, port: use.port };
    input.checkAbort();
  }
  let metroUrl: string | null = null;
  let metroPort: number | null = null;
  if (app.bundler && app.platform !== "web") {
    step("Starting the bundler");
    const b = app.bundler;
    const use = await deps.devServers.ensure({
      projectId: project.id,
      checkout: at,
      mainRoot: project.root,
      name: bundlerName(config, appKey),
      spec: { start: b.start, cwd: b.cwd, port: b.port, ready: b.ready, env: withLocal(b.env), clearOnEnvChange: b.clearOnEnvChange, kind: "bundler" },
      vars,
      log: say,
      signal: input.signal,
    });
    uses.push(use);
    metroUrl = use.url;
    metroPort = use.port;
    vars.bundler = { port: use.port, url: use.url, urlEncoded: encodeURIComponent(use.url) };
  }
  const base = baseServiceOf(config, appKey);
  return { vars, metroUrl, metroPort, baseUrl: base ? (services[base]?.url ?? null) : null };
}

/** The deep link that points the dev build at this checkout's bundler. */
export function devClientUrl(app: AppConfig, metroUrl: string, metroPort: number, vars: Record<string, unknown>): string | null {
  if (app.openUrl) return fillTemplate(app.openUrl, vars);
  const kind = app.appKind ?? (app.scheme ? "expo-dev-client" : null);
  if (kind === "expo-dev-client" && app.scheme) return `${app.scheme}://expo-development-client/?url=${encodeURIComponent(metroUrl)}&disableOnboarding=1&__expo_disable_fab=1`;
  if (kind === "expo-go") return `exp://127.0.0.1:${metroPort}`;
  return null;
}

/**
 * VIBEBOARD_PRODUCTION_DATA=1 when the project's setup says it runs against production data: flows can skip
 * writes, and the shot runtime keeps element-map text to interactive elements and headings, masked.
 */
function productionDataEnv(ctx: Ctx, projectId: Id): Record<string, string> {
  try {
    return ctx.services.setup?.get(projectId).productionData ? { VIBEBOARD_PRODUCTION_DATA: "1" } : {};
  } catch (err) {
    ctx.log.warn("could not read the project setup (production data)", { projectId, error: (err as Error).message });
    return {};
  }
}

/** The selectors this machine hides in the project's captures (the board's "Hide in captures"). */
function localHides(ctx: Ctx, projectId: Id): string[] {
  try {
    return ctx.services.setup?.get(projectId).captureHide ?? [];
  } catch (err) {
    ctx.log.warn("could not read the project setup (capture hides)", { projectId, error: (err as Error).message });
    return [];
  }
}

function flowEnv(app: AppConfig, run: Run, servers: Servers): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(app.env ?? {})) env[k] = fillTemplate(String(v), servers.vars);
  env.VIBEBOARD_RUN_ID = run.id;
  if (app.appId) env.VIBEBOARD_APP_ID = app.appId;
  if (servers.metroUrl && servers.metroPort) {
    env.VIBEBOARD_METRO_URL = servers.metroUrl;
    const link = devClientUrl(app, servers.metroUrl, servers.metroPort, servers.vars);
    if (link) env.VIBEBOARD_DEV_CLIENT_URL = link;
  }
  if (servers.baseUrl) env.VIBEBOARD_BASE_URL = servers.baseUrl;
  return env;
}

// ------------------------------------------------------------------ flows

/** The run's flows as jobs, their files read from `flowsRoot` (the run's checkout, or the main checkout for a page run on the base flows). */
function buildJobs(ctx: Ctx, project: Project, config: VibeBoardConfig, app: AppConfig, run: Run, flowsRoot: string): FlowJob[] {
  let known: Flow[] = [];
  try {
    known = ctx.services.board.flows(project.id);
  } catch {}
  return run.flowIds.map((flowId) => {
    const file = flowFileAt(flowsRoot, app, flowId);
    const boardFlow = known.find((f) => f.id === flowId);
    let name = boardFlow?.name ?? titleFromId((flowId.split("/").pop() ?? flowId).replace(/\..*$/, ""));
    let shotNames: string[] = [];
    if (existsSync(file)) {
      try {
        const parsed = parseFlowFile({ root: flowsRoot, appId: run.app, app, config, repoRelPath: flowId, text: readFileSync(file, "utf8") });
        shotNames = parsed.screens.map((s) => s.name);
        name = boardFlow?.name ?? parsed.name;
      } catch {}
    }
    return { flowId, name, file, shotNames };
  });
}

/**
 * A flow that was not run for want of a sign-in: its lane says so, and its health is computed again
 * without the "sign in" failures older vibeboard versions recorded for it.
 */
export function markNeedsSignIn(deps: Pick<ExecDeps, "ctx" | "runDir">, projectId: Id, flowId: string, block: SignInBlock): void {
  try {
    const history = flowHistory(deps, projectId, flowId, null);
    const health = healthOf(history);
    deps.ctx.services.board.updateFlow(projectId, flowId, { health: { ...health, needsSignIn: { ...block, at: now() } } });
  } catch (err) {
    deps.ctx.log.warn("could not mark a flow as needing a sign-in", { flowId, error: (err as Error).message });
  }
}

/** A flow's health computed again from its recorded results (without old "sign in" failures). */
export function settleHealth(deps: Pick<ExecDeps, "ctx" | "runDir">, projectId: Id, flowId: string): void {
  try {
    deps.ctx.services.board.updateFlow(projectId, flowId, { health: healthOf(flowHistory(deps, projectId, flowId, null)) });
  } catch (err) {
    deps.ctx.log.warn("could not recompute a flow's health", { flowId, error: (err as Error).message });
  }
}

/** Flow id -> the shot names of the asked screens it takes, in the order it takes them (flows that take none run in full). */
function stopNames(project: Project, config: VibeBoardConfig, app: AppConfig, run: Run, flowsRoot: string, jobs: FlowJob[], screens: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const job of jobs) {
    try {
      const parsed = parseFlowFile({ root: flowsRoot, appId: run.app, app, config, repoRelPath: job.flowId, text: readFileSync(job.file, "utf8") });
      const names = parsed.screens.filter((s) => screens.includes(s.screenId)).map((s) => s.name);
      if (names.length) out.set(job.flowId, names);
    } catch {
      // A flow that cannot be read runs in full and fails there with its own reason.
    }
  }
  return out;
}

// ------------------------------------------------------------------ role variants

interface PassesInput {
  deps: ExecDeps;
  state: ActiveRun;
  project: Project;
  app: AppConfig;
  rc: RunnerContext;
  runner: FlowRunner;
  jobs: FlowJob[];
  /** The flows' env: every saved role's <ROLE>_EMAIL / <ROLE>_PASSWORD among it. */
  env: Record<string, string>;
  redactor: Redactor;
  /** Scoped captures: flow id -> the shot names it stops after. */
  stops: Map<string, string[]>;
  say: (line: string) => void;
}

/**
 * Run the jobs pass by pass (roles.ts): each pass with its role's env, its own folder (a runner's report and
 * outputs are per invocation), the variant passes on the primary device only. Outcomes of a pass of another
 * role than the flow's own are tagged with it; a failed variant is settled as "no access" or broken.
 */
async function runRolePasses(input: PassesInput): Promise<{ main: FlowOutcome[]; variants: FlowOutcome[] }> {
  const { deps, state, app, rc, say } = input;
  const flowIds = input.jobs.map((j) => j.flowId);
  const { passes, notes } = rolePasses(flowIds, rolePlans(deps.ctx, input.project.id, flowIds, say), (role) => envCanSignIn(input.env, role));
  for (const note of notes) say(note);
  const main: FlowOutcome[] = [];
  const variants: FlowOutcome[] = [];
  const capture = variantCapture(rc.capture);
  for (const pass of passes) {
    const jobs = input.jobs.filter((j) => pass.flowIds.includes(j.flowId));
    if (pass.kind === "main" && main.length && (state.abort.signal.aborted || deps.shouldYield(state))) {
      // Not reached: requeued with the run's other skipped flows (or cancelled with it).
      main.push(...jobs.map((j) => skippedOutcome(j, state.abort.signal.aborted ? "cancelled" : "skipped")));
      continue;
    }
    if (pass.kind === "variant") {
      if (state.abort.signal.aborted || main.some((o) => o.status === "skipped" || o.status === "cancelled")) break;
      if (capture === null) {
        say(`role variants not captured: they are taken on ${app.title}'s primary device, which this capture leaves out`);
        break;
      }
    }
    const env = await flowPassEnv(app, input.env, pass, rc.runDir);
    input.redactor.addEnv(env);
    const dir = pass.base ? join(rc.runDir, "roles", `${pass.kind}-${pass.base}-as-${pass.role}`) : rc.runDir;
    await mkdir(dir, { recursive: true });
    if (pass.base) say(`${pass.kind === "variant" ? "role variant" : "primary role"}: ${jobs.map((j) => j.flowId).join(", ")}${asRole(pass.role)}${pass.role !== pass.base ? ` (its sign-in under ${pass.base}'s names)` : ""}`);
    const tag = pass.role && pass.role !== pass.base ? pass.role : undefined;
    const passRc: RunnerContext = {
      ...rc,
      env,
      runDir: dir,
      ...(pass.kind === "variant" && capture ? { capture } : {}),
      afterFlow: async (o) => {
        if (tag) o.role = tag;
        await rc.afterFlow(o);
      },
    };
    const out = await input.runner(jobs, passRc);
    for (const o of out) if (tag) o.role = tag;
    if (pass.kind === "main") main.push(...out);
    else variants.push(...settleVariants(input, pass, jobs, out, main));
  }
  return { main, variants };
}

/** Decide each failed run of a variant pass (no access or broken) and log what it came to. */
function settleVariants(input: PassesInput, pass: RolePass, jobs: FlowJob[], out: FlowOutcome[], main: FlowOutcome[]): FlowOutcome[] {
  const { app, say } = input;
  for (const o of out) {
    const job = jobs.find((j) => j.flowId === o.flowId);
    if (!job) continue;
    const primaryPassed = main.some((m) => m.flowId === o.flowId && m.status === "passed" && storedDevice(app, m.device) === PRIMARY);
    const failure = o.failure;
    const result = settleVariant(o, { target: targetShot(job, input.stops.get(job.flowId)), callsExpectAccess: callsExpectAccess(job.file), primaryPassed, device: storedDevice(app, o.device) });
    if (result === "no-access") say(`flow ${o.flowId}: no access${asRole(pass.role)}${failure?.imagePath ? "" : " (no failure screenshot to show)"}`);
    if (result === "broken") say(`flow ${o.flowId}${asRole(pass.role)}: broke at ${failure?.step ?? "an unknown step"} before reaching its screen: no shot for this variant (flow health is not affected)`);
  }
  return out;
}

/** The plans of the run's flows that have role variants (none when the board cannot say). */
function rolePlans(ctx: Ctx, projectId: Id, flowIds: string[], say: (line: string) => void): Map<string, FlowRolePlan> {
  try {
    return ctx.services.board.rolePlan(projectId, flowIds);
  } catch (err) {
    say(`role variants not planned: ${(err as Error).message}`);
    return new Map();
  }
}

/** A variant pass's capture: the primary device alone; null when this capture leaves it out; unchanged without devices. */
function variantCapture(capture: CapturePlan | undefined): CapturePlan | undefined | null {
  if (!capture?.devices || !capture.primary) return capture;
  const primary = capture.devices.find((d) => d.id === capture.primary);
  return primary ? { ...capture, devices: [primary] } : null;
}

/**
 * A pass's flow env (roles.ts passEnv), plus <runDir>/auth for Playwright, where signIn() keeps each role's
 * signed-in state for the run's other flows. Maestro gets env as -e KEY=VALUE: an empty role is left out.
 */
async function flowPassEnv(app: AppConfig, env: Record<string, string>, pass: RolePass, runDir: string): Promise<Record<string, string>> {
  const out = passEnv(env, pass);
  if (app.runner === "playwright") {
    out[AUTH_DIR_ENV] = join(runDir, "auth");
    await mkdir(out[AUTH_DIR_ENV], { recursive: true });
  }
  if (app.runner === "maestro" && !out[ROLE_ENV]) delete out[ROLE_ENV];
  return out;
}

/**
 * An open session's env: as the role it was asked for (OpenTarget.role, its sign-in under the flow's own
 * names), else the flow's own; signIn() keeps its state in the run's auth folder.
 */
async function openRoleEnv(input: { app: AppConfig; env: Record<string, string>; runDir: string; target: OpenTarget; flowId: string }): Promise<Record<string, string>> {
  const { target, env } = input;
  const remap = target.role && target.base && target.role !== target.base;
  if (remap && !envCanSignIn(env, target.role as string)) throw new StepError(`no sign-in saved for ${target.role}: add its email and password on the board (Capture → Sign-in accounts)`);
  const pass: RolePass = { kind: "main", base: target.role && target.base ? target.base : null, role: target.role && target.base ? target.role : null, flowIds: [input.flowId] };
  return flowPassEnv(input.app, env, pass, input.runDir);
}

function pickRunner(app: AppConfig, servers: Servers, stopAfter: StopAfter | null = null): FlowRunner {
  if (app.runner === "maestro") return runMaestro;
  if (app.runner === "playwright") return makePlaywrightRunner(servers.baseUrl, null, stopAfter);
  return makeCustomRunner({ metroUrl: servers.metroUrl, baseUrl: servers.baseUrl });
}

function runnerContext(
  deps: ExecDeps,
  state: ActiveRun,
  input: { project: Project; app: AppConfig; config: VibeBoardConfig; runDir: string; checkout: string; env: Record<string, string>; vars: Record<string, unknown>; deadline: number; say: (line: string) => void; capture?: CapturePlan },
): RunnerContext {
  const run = state.run;
  const row = state.table;
  return {
    procs: deps.procs,
    runId: run.id,
    runDir: input.runDir,
    checkout: input.checkout,
    appKey: run.app,
    app: input.app,
    device: { udid: row.udid, name: row.device_name },
    ...(input.capture ? { capture: input.capture } : {}),
    env: input.env,
    vars: { ...input.vars, udid: row.udid ?? "", deviceName: row.device_name },
    log: input.say,
    signal: state.abort.signal,
    deadline: input.deadline,
    retries: input.config.run?.retries ?? DEFAULT_RETRIES,
    flowRetries: input.config.run?.retries ?? null,
    onSpawn: (pid) => deps.trackGroup(state, pid),
    progress: (p) => {
      run.progress = { flowId: p.flowId, flowIndex: p.flowIndex, flowCount: run.progress.flowCount, step: p.step, stepIndex: p.stepIndex, stepCount: p.stepCount };
      deps.update(state);
    },
    recoverDevice: async (reason) => {
      run.attempt += 1;
      deps.update(state, { now: true });
      await deps.tables.recover(row, state.abort.signal, input.say);
      input.say(`recovered ${row.name} after: ${reason}`);
    },
    retryReason: (reason) => {
      run.retryReasons.push(reason);
      deps.update(state, { now: true });
    },
    shouldYield: () => deps.shouldYield(state),
    afterFlow: async (outcome) => {
      const flow = `flow ${outcome.flowId}${outcome.device ? ` on ${outcome.device}` : ""}${asRole(outcome.role)}`;
      input.say(`${flow}: ${outcome.status}${outcome.files.length ? `, ${outcome.files.length} screenshot(s)` : ""}`);
      if (outcome.failure?.page) input.say(`page at failure:\n${outcome.failure.page}`);
      if (outcome.note) input.say(`${flow}: ${outcome.note}`);
      const foreign = await deps.tables.foreignDrivers(row);
      if (foreign.length && !run.tainted) {
        run.tainted = true;
        input.say(`another driver touched ${row.name} during the run (${describeDrivers(foreign)}): shots marked tainted`);
        deps.update(state, { now: true });
      }
    },
  };
}

// ------------------------------------------------------------------ results

async function ingest(deps: ExecDeps, state: ActiveRun, project: Project, git: GitState, jobs: FlowJob[], outcomes: FlowOutcome[], say: (line: string) => void): Promise<void> {
  const run = state.run;
  // A page worktree is detached (no branch): its shots are recorded on the page's branch.
  const branchAs = run.pageId ? pageBranch(deps.ctx, project.id, run.pageId) : null;
  for (const outcome of outcomes) {
    if (!outcome.files.length || outcome.status === "cancelled") continue;
    const job = jobs.find((j) => j.flowId === outcome.flowId);
    run.progress = { ...run.progress, step: `Storing ${job?.name ?? outcome.flowId}` };
    deps.update(state);
    const res = await deps.ctx.services.board.ingest({
      projectId: project.id,
      runId: run.id,
      app: run.app,
      flowId: outcome.flowId,
      git,
      trigger: run.trigger,
      taskId: run.taskId,
      tainted: run.tainted,
      pageId: run.pageId,
      branchAs,
      files: outcome.files,
      role: outcome.role ?? null,
    });
    for (const s of res.shots) if (!run.shotIds.includes(s.id)) run.shotIds.push(s.id);
    run.newVersions += res.newVersions;
    say(`stored ${res.shots.length} shot(s) of ${outcome.flowId}${outcome.device ? ` on ${outcome.device}` : ""}${asRole(outcome.role)}${outcome.files.some((f) => f.access === "none") ? " (no access)" : ""}${res.newVersions ? `, ${res.newVersions} new version(s)` : ""}${res.flaky.length ? `; flaky: ${res.flaky.join(", ")}` : ""}${res.passedThrough?.length ? `; passed through ${res.passedThrough.join(", ")} (other flows own them)` : ""}`);
  }
}

/** True for a run on a worktree page: its checkout is the owner's own worktree. */
function onOwnersWorktree(ctx: Ctx, projectId: Id, pageId: Id | null): boolean {
  if (!pageId) return false;
  try {
    return ctx.services.pages?.get(projectId, pageId).worktree === true;
  } catch {
    return false;
  }
}

/** The branch a page worktree's shots are on (it is detached); null for a worktree page, whose checkout has its own branch. */
function pageBranch(ctx: Ctx, projectId: Id, pageId: Id): string | null {
  try {
    const page = ctx.services.pages?.get(projectId, pageId);
    return page && !page.worktree ? page.branch : null;
  } catch {
    return null;
  }
}

async function failureImageUrl(ctx: Ctx, project: Project, path: string | null): Promise<string | null> {
  if (!path) return null;
  try {
    const { hash } = await ctx.services.board.storeImage(project.id, await readFile(path));
    return `/api/p/${encodeURIComponent(project.slug)}/images/${hash}.png`;
  } catch {
    return null;
  }
}

/** The page snapshot in a few words: its first lines without the YAML dashes. */
function pageGist(page: string): string {
  const text = page.split("\n").map((l) => l.replace(/^\s*-\s*/, "").trim()).filter(Boolean).slice(0, 3).join(" · ");
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
}

/**
 * Per-flow results of every run are kept in <runDir>/flows.json (one per flow and device for an app with
 * devices); health is computed from the last ones, per device, the worst device winning.
 */
async function recordHealth(deps: ExecDeps, state: ActiveRun, project: Project, app: AppConfig, git: GitState, jobs: FlowJob[], outcomes: FlowOutcome[], runDir: string, say: (line: string) => void): Promise<void> {
  const { ctx } = deps;
  const run = state.run;
  const at = now();
  const results: { result: FlowResult & { flowId: string }; outcome: FlowOutcome }[] = [];
  for (const o of outcomes) {
    if (o.status !== "passed" && o.status !== "failed") continue;
    const imageUrl = o.failure ? await failureImageUrl(ctx, project, o.failure.imagePath) : null;
    const result: FlowResult & { flowId: string } = {
      flowId: o.flowId,
      runId: run.id,
      status: o.status,
      retried: o.retried,
      inputsKey: git.inputs[run.app] ?? null,
      head: git.head,
      at,
      failure: o.failure ? { step: o.failure.step, stepIndex: o.failure.stepIndex, stepCount: o.failure.stepCount, imageUrl, message: o.failure.page ? `${o.failure.message}\nPage at failure:\n${o.failure.page}` : o.failure.message } : null,
      ...(o.device ? { device: storedDevice(app, o.device) } : {}),
    };
    results.push({ result, outcome: o });
  }
  // A page run tries another branch's code: its results stay on the run, never in the lanes' health
  // (a flow failing on staging is not failing on the board).
  if (!run.pageId) await writeFile(join(runDir, "flows.json"), JSON.stringify(results.map((r) => r.result), null, 2));
  // Devices dropped from the config no longer count.
  const devices = appDevices(app)?.map((d) => storedDevice(app, d.id)) ?? [""];
  for (const flowId of run.pageId ? [] : [...new Set(results.map((r) => r.result.flowId))]) {
    const mine = results.filter((r) => r.result.flowId === flowId).map((r) => r.result);
    const health = healthOf([...mine, ...flowHistory(deps, project.id, flowId, run.id)], devices);
    try {
      ctx.services.board.updateFlow(project.id, flowId, { health });
      if (mine.some((r) => r.status === "failed") && health.failure) ctx.services.board.recordFailure(project.id, flowId, health.failure);
    } catch (err) {
      say(`flow health of ${flowId} not saved: ${(err as Error).message}`);
    }
  }
  for (const { result, outcome } of results) {
    if (result.status === "failed" && !run.failure) {
      const job = jobs.find((j) => j.flowId === result.flowId);
      run.failure = { flowId: result.flowId, step: result.failure?.step ?? "unknown step", stepIndex: result.failure?.stepIndex ?? 0, imageUrl: result.failure?.imageUrl ?? null };
      const page = outcome.failure?.page;
      run.error = `${job?.name ?? result.flowId} failed at ${result.failure?.step ?? "an unknown step"}: ${firstLine(result.failure?.message ?? "")}`.replace(/: $/, "") + (page ? ` (the page showed: ${pageGist(page)})` : "");
    }
  }
}

/** A flow's recorded results of its last runs, newest first (every device's of a run). */
function flowHistory(deps: Pick<ExecDeps, "ctx" | "runDir">, projectId: Id, flowId: string, exceptRunId: Id | null): FlowResult[] {
  const out: FlowResult[] = [];
  // Page runs keep no results: the window is the flow's last runs on the board's own checkouts.
  const runs = queryRuns(deps.ctx.db, { projectId, flowId, statuses: ["passed", "failed"], limit: HEALTH_WINDOW * 4 }).filter(({ run }) => !run.pageId);
  for (const { run } of runs.slice(0, HEALTH_WINDOW)) {
    if (run.id === exceptRunId) continue;
    try {
      const list = JSON.parse(readFileSync(join(deps.runDir(run), "flows.json"), "utf8")) as (FlowResult & { flowId: string })[];
      // Flows without a saved sign-in were recorded as failing "sign in" before they were simply not run.
      for (const hit of list) if (hit.flowId === flowId && !(hit.status === "failed" && hit.failure?.step === SIGN_IN_STEP)) out.push(hit);
    } catch {}
  }
  return out;
}

/** The run's end: its status from the primary runs; role variants are counted in the summary, never its status. */
function finish(state: ActiveRun, outcomes: FlowOutcome[], jobs: FlowJob[], say: (line: string) => void, variants: FlowOutcome[] = []): void {
  const run = state.run;
  const failed = outcomes.filter((o) => o.status === "failed");
  const passed = outcomes.filter((o) => o.status === "passed");
  const blocked = outcomes.filter((o) => o.status === "blocked");
  run.progress = { ...run.progress, flowIndex: Math.max(0, jobs.length - 1), step: null };
  if (state.abort.signal.aborted && state.stopReason) {
    run.status = state.stopReason.status;
    run.error = state.stopReason.message;
  } else if (failed.length) {
    run.status = "failed";
    if (!run.error) run.error = `${failed.length} of ${outcomes.length} ${outcomes.some((o) => o.device) ? "flow runs (one per device)" : "flow(s)"} failed.`;
  } else if (!passed.length) {
    run.status = "failed";
    run.error = "No flow ran.";
  } else {
    run.status = "passed";
  }
  const notRun = outcomes.length - passed.length - failed.length - blocked.length;
  say(`${passed.length} passed, ${failed.length} failed${blocked.length ? `, ${blocked.length} waiting for a sign-in` : ""}${notRun ? `, ${notRun} not run` : ""}; ${run.shotIds.length} shot(s), ${run.newVersions} new version(s)`);
  if (variants.length) say(variantSummary(variants));
}

/** "role variants: 3 captured (1 no access), 1 broken". */
function variantSummary(variants: FlowOutcome[]): string {
  const passed = variants.filter((o) => o.status === "passed");
  const none = passed.filter((o) => o.access === "none").length;
  const broken = variants.filter((o) => o.status === "failed").length;
  const notRun = variants.length - passed.length - broken;
  return `role variants: ${passed.length} captured${none ? ` (${none} no access)` : ""}${broken ? `, ${broken} broken` : ""}${notRun ? `, ${notRun} not run` : ""}`;
}

function notifyFailure(ctx: Ctx, project: Project | null, run: Run): void {
  // A warm-up is not work anyone asked for: its failure shows in the warm status only.
  // Apply's check reports to the thread it applies: a toast about it would only cover the answer.
  if (run.priority === "auto" || run.trigger === "warm" || run.trigger === "verify" || !project) return;
  try {
    ctx.services.notify.notify({
      projectId: project.id,
      kind: "run-failed",
      title: `Run failed: ${project.name} · ${run.app}`,
      body: run.error ?? "The run failed.",
      link: `/p/${encodeURIComponent(project.slug)}/runs?run=${encodeURIComponent(run.id)}`,
    });
  } catch (err) {
    ctx.log.warn("run failure notification failed", err);
  }
}
