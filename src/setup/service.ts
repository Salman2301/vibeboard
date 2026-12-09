// SetupService: the project's setup (roles, environments, explore budget, production data), proposed by the
// read-only init task and confirmed by the owner. Confirming creates the explore pages and the role
// accounts (never their credentials), seeds the base page's frontier, adds the notes to project memory,
// closes the init task and starts the first budgeted explore. Projects added before setup existed get a
// synthesized "ready" setup and keep working; a project added while the daemon runs starts at "new".
import { existsSync } from "node:fs";
import type { Ctx, SetupService } from "../core/context.ts";
import { HttpError } from "../core/context.ts";
import { now } from "../core/util.ts";
import { accountsFile, listAccounts, saveAccount } from "../runner/accounts.ts";
import type { VibeBoardConfig } from "../shared/config.ts";
import type { OnboardingMemo } from "../shared/onboarding.ts";
import type { Author, Id, ModelSelection, Page, Project, ProjectSetup, SetupConfirm, SetupEnvironment, SetupPatch, SetupProposalInput, SetupRole, SetupRoute, SetupState, Task, TaskState } from "../shared/types.ts";
import { addMemory, memoryFile, memorySecrets } from "../tasks/memory.ts";
import { isProductionData, readSetup, setupFile, writeSetup } from "./store.ts";
import {
  baseEnvironment,
  checkStrings,
  DEFAULT_BUDGET,
  mergeRoles,
  parseBudget,
  parseEnvironments,
  parseNotes,
  parseProposal,
  parseRoles,
  parseRoutes,
  parseSignUp,
  Problems,
  type SetupRules,
  withBase,
  withPublic,
} from "./validate.ts";

const FINAL: readonly TaskState[] = ["applied", "discarded", "failed"];
const STATES: readonly SetupState[] = ["new", "initializing", "proposed", "ready"];

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Hide in captures: how many selectors, and how long one may be. */
const MAX_CAPTURE_HIDE = 100;
const MAX_SELECTOR = 300;

/**
 * A selector to hide in captures: CSS (the shot runtime puts it in a style rule, wrapped in :is(), and drops it when
 * the browser can't parse it). Braces, semicolons and comments would end the rule, so they are refused here.
 */
export function parseHideSelector(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, "selector must be a CSS selector", "invalid_selector");
  const css = value.trim().replace(/\s+/g, " ");
  if (css.length > MAX_SELECTOR) throw new HttpError(400, `selector is longer than ${MAX_SELECTOR} characters`, "invalid_selector");
  if (/[{};]|\/\*|<\//.test(css)) throw new HttpError(400, "selector must be a CSS selector (no braces, semicolons or comments)", "invalid_selector");
  if (/^(html|body|:root|\*)$/i.test(css)) throw new HttpError(400, `Hiding ${css} would hide the whole page`, "invalid_selector");
  return css;
}

export class SetupServiceImpl implements SetupService {
  readonly #ctx: Ctx;

  constructor(ctx: Ctx) {
    this.#ctx = ctx;
  }

  get services() {
    return this.#ctx.services;
  }

  get(projectId: Id): ProjectSetup {
    const project = this.#ctx.services.projects.get(projectId);
    const stored = this.#read(project);
    return stored ? this.#derive(project, stored) : this.#synthesize(project, "ready");
  }

  save(projectId: Id, patch: SetupPatch & Partial<Pick<ProjectSetup, "state" | "initTaskId">>): ProjectSetup {
    const project = this.#ctx.services.projects.get(projectId);
    const next = { ...this.get(project.id) };
    const rules = this.#rules(project.id);
    const problems = new Problems();
    if (patch.roles !== undefined) {
      checkStrings(patch.roles, "roles", rules, problems);
      next.roles = withPublic(parseRoles(patch.roles, "roles", rules, problems));
    }
    if (patch.environments !== undefined) {
      checkStrings(patch.environments, "environments", rules, problems);
      next.environments = withBase(parseEnvironments(patch.environments, "environments", problems), project.baseBranch);
    }
    if (patch.budget !== undefined) next.budget = parseBudget(patch.budget, "budget", problems);
    if (patch.productionData !== undefined) {
      if (typeof patch.productionData === "boolean") next.productionData = patch.productionData;
      else problems.add("productionData", "must be true or false");
    }
    if (patch.signUp !== undefined) {
      const signUp = parseSignUp(patch.signUp, "signUp", problems);
      if (signUp?.enabled && isProductionData(next)) {
        let local = false;
        try {
          local = this.#ctx.services.localEnv?.summary(project.id).useForCaptures === true;
        } catch {}
        if (!local) problems.add("signUp", "the setup says this app runs against production data: turn on Use for captures (Local environment) first, so fresh accounts only reach the local stack");
      }
      next.signUp = signUp;
    }
    if (patch.state !== undefined) {
      if (STATES.includes(patch.state)) next.state = patch.state;
      else problems.add("state", `must be one of ${STATES.join(", ")}`);
    }
    if (patch.initTaskId !== undefined) next.initTaskId = patch.initTaskId;
    problems.throwIfAny("The setup");
    return this.#write(project, next);
  }

  /**
   * "Hide in captures" on the board: add a CSS selector to (or take it off) this machine's hide list for the
   * project. Never written into the repo's config; the next capture runs with it (a new capture key).
   */
  setCaptureHide(projectId: Id, selector: unknown, hide: boolean): ProjectSetup {
    const project = this.#ctx.services.projects.get(projectId);
    const css = parseHideSelector(selector);
    const current = this.get(project.id);
    const list = current.captureHide ?? [];
    if (hide === list.includes(css)) return current;
    const next = hide ? [...list, css] : list.filter((s) => s !== css);
    if (next.length > MAX_CAPTURE_HIDE) throw new HttpError(400, `At most ${MAX_CAPTURE_HIDE} selectors can be hidden from the board`, "too_many_hides");
    this.#ctx.log.info(hide ? "setup: hidden in captures" : "setup: shown in captures again", { project: project.slug, selector: css });
    return this.#write(project, { ...current, captureHide: next });
  }

  submitProposal(taskId: Id, input: SetupProposalInput): ProjectSetup {
    const { projects, tasks } = this.#ctx.services;
    const task = tasks.get(taskId);
    if (task.kind !== "init") throw new HttpError(400, `Task #${task.number} is a ${task.kind} task: only project setup tasks submit a setup proposal.`, "not_init_task");
    if (FINAL.includes(task.state)) throw new HttpError(409, `Task #${task.number} is ${task.state}: start a new setup from the setup page.`, "task_closed");
    const project = projects.get(task.projectId);
    const proposal = parseProposal(input, this.#rules(project.id));
    const setup = this.#write(project, { ...this.get(project.id), state: "proposed", initTaskId: task.id, proposal: { ...proposal, taskId: task.id, submittedAt: now() } });
    this.#ctx.log.info("setup: proposal submitted", { project: project.slug, taskId: task.id, roles: proposal.roles.length, environments: proposal.environments.length, routes: proposal.routes.length });
    return setup;
  }

  async confirm(projectId: Id, input: SetupConfirm, by: Author): Promise<ProjectSetup> {
    const project = this.#ctx.services.projects.get(projectId);
    const current = this.get(project.id);
    const rules = this.#rules(project.id);
    const problems = new Problems();
    const body = (input && typeof input === "object" ? input : {}) as Partial<SetupConfirm>;
    checkStrings(body, "", rules, problems);
    // No roles in the body means "take the proposal as it is", like routes and notes below.
    const roles = mergeRoles(current.roles, body.roles === undefined ? (current.proposal?.roles ?? []) : parseRoles(body.roles, "roles", rules, problems));
    const environments = withBase(parseEnvironments(body.environments, "environments", problems), project.baseBranch);
    const budget = parseBudget(body.budget, "budget", problems);
    let productionData = current.proposal?.productionData ?? current.productionData;
    if (body.productionData !== undefined) {
      if (typeof body.productionData === "boolean") productionData = body.productionData;
      else problems.add("productionData", "must be true or false");
    }
    const routes = body.routes === undefined ? (current.proposal?.routes ?? []) : parseRoutes(body.routes, "routes", roles.map((r) => r.id), rules, problems);
    const notes = body.notes === undefined ? (current.proposal?.notes ?? []) : parseNotes(body.notes, "notes", problems);
    if (body.explore !== undefined && typeof body.explore !== "boolean") problems.add("explore", "must be true or false");
    problems.throwIfAny("The setup");
    // With production data the first explore needs the owner's explicit tick.
    const explore = body.explore ?? !productionData;

    this.#write(project, { ...current, roles, environments, budget, productionData, state: "ready", confirmedAt: now() });
    const trouble: string[] = [];
    this.#saveRoles(project, roles, trouble);
    const base = await this.#ensurePages(project, environments, budget, by, trouble);
    if (base && routes.length) this.#seedFrontier(project, base, routes, current.initTaskId, trouble);
    this.#remember(project, notes, by, current.initTaskId, trouble);
    await this.#finishInit(current.initTaskId, by, trouble);
    if (explore) await this.#firstExplore(project, base, budget, by, trouble);
    this.#ctx.log.info("setup: confirmed", { project: project.slug, roles: roles.length, environments: environments.length, routes: routes.length, notes: notes.length, explore, by: by.name });
    if (trouble.length) {
      this.#ctx.log.warn("setup: confirmed with problems", { project: project.slug, trouble });
      try {
        this.#ctx.services.notify.notify({ projectId: project.id, kind: "needs-you", title: `Setup of ${project.name} confirmed with problems`, body: trouble.join("\n"), link: `/p/${project.slug}/setup` });
      } catch (error) {
        this.#ctx.log.warn("setup: notification failed", { error: errorText(error) });
      }
    }
    return this.get(project.id);
  }

  async initialize(projectId: Id, input: { model?: ModelSelection | null }, by: Author): Promise<Task> {
    const project = this.#ctx.services.projects.get(projectId);
    // A second click while the init task runs gets the same task.
    const live = this.#liveInit(this.get(project.id).initTaskId);
    if (live) return live;
    const task = await this.#ctx.services.tasks.launch(project.id, "init", { model: input.model ?? undefined }, by);
    this.#write(project, { ...this.get(project.id), state: "initializing", initTaskId: task.id });
    return task;
  }

  /** A project added while the daemon runs: its setup starts at "new" (Add project leads to the setup page). */
  markNew(projectId: Id): void {
    const project = this.#ctx.services.projects.get(projectId);
    if (existsSync(setupFile(this.#ctx.home, project.id))) return;
    this.#write(project, { ...this.#synthesize(project, "new"), onboarding: { started: true } });
  }

  /** The Get started checklist's memory (skipped steps, whether the board strip applies). */
  updateOnboarding(projectId: Id, change: (memo: OnboardingMemo) => OnboardingMemo): ProjectSetup {
    const project = this.#ctx.services.projects.get(projectId);
    const current = this.get(project.id);
    return this.#write(project, { ...current, onboarding: change({ ...(current.onboarding ?? {}) }) });
  }

  // ------------------------------------------------------------ the file

  #read(project: Project): ProjectSetup | null {
    try {
      return readSetup(setupFile(this.#ctx.home, project.id));
    } catch (error) {
      throw new HttpError(500, `Could not read the setup of ${project.name}: ${errorText(error)}`, "setup_unreadable");
    }
  }

  #write(project: Project, setup: ProjectSetup): ProjectSetup {
    writeSetup(setupFile(this.#ctx.home, project.id), { ...setup, projectId: project.id, updatedAt: now() });
    const fresh = this.get(project.id);
    this.#ctx.bus.emit({ type: "setup.changed", projectId: project.id, setup: fresh });
    return fresh;
  }

  /** Stored setup as it reads now: every saved account role is listed, and an init task that ended without a proposal leaves it "new". */
  #derive(project: Project, stored: ProjectSetup): ProjectSetup {
    const named = new Set(stored.roles.map((r) => r.id));
    const roles = withPublic([...stored.roles, ...this.#accountRoles(project.id).filter((r) => !named.has(r.id))]);
    const state = stored.state === "initializing" && !this.#liveInit(stored.initTaskId) ? "new" : stored.state;
    return { ...stored, projectId: project.id, state, roles, environments: withBase(stored.environments, project.baseBranch) };
  }

  #synthesize(project: Project, state: SetupState): ProjectSetup {
    return {
      projectId: project.id,
      state,
      initTaskId: null,
      proposal: null,
      roles: withPublic(this.#accountRoles(project.id)),
      environments: [baseEnvironment(project.baseBranch)],
      budget: DEFAULT_BUDGET,
      productionData: false,
      confirmedAt: null,
      updatedAt: project.updatedAt,
    };
  }

  /** The sign-in roles of the config and accounts.json, as setup roles. */
  #accountRoles(projectId: Id): SetupRole[] {
    try {
      return listAccounts(this.#config(projectId), accountsFile(this.#ctx.home, projectId)).map((a) => ({
        id: a.id,
        title: a.title,
        description: a.description,
        public: false,
        apps: a.apps,
        home: null,
        signIn: null,
        accountHint: null,
      }));
    } catch {
      return [];
    }
  }

  #config(projectId: Id): VibeBoardConfig | null {
    try {
      return this.#ctx.services.projects.config(projectId);
    } catch {
      return null;
    }
  }

  #rules(projectId: Id): SetupRules {
    const config = this.#config(projectId);
    return { apps: Object.keys(config?.apps ?? {}), secrets: memorySecrets(this.#ctx.home, projectId, config) };
  }

  #liveInit(taskId: Id | null): Task | null {
    if (!taskId) return null;
    try {
      const task = this.#ctx.services.tasks.get(taskId);
      return FINAL.includes(task.state) ? null : task;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------ confirm's steps (each one best effort)

  /** New signed-in roles get an account entry without credentials; roles that have one already are left as they are. */
  #saveRoles(project: Project, roles: SetupRole[], trouble: string[]): void {
    const config = this.#config(project.id);
    const file = accountsFile(this.#ctx.home, project.id);
    const apps = Object.keys(config?.apps ?? {});
    let existing: Set<string>;
    try {
      existing = new Set(listAccounts(config, file).map((a) => a.id));
    } catch (error) {
      trouble.push(`sign-in roles: ${errorText(error)}`);
      return;
    }
    for (const role of roles) {
      if (role.public || existing.has(role.id)) continue;
      try {
        saveAccount(config, file, role.id, { title: role.title, description: role.description, apps: role.apps.filter((a) => apps.includes(a)) });
      } catch (error) {
        trouble.push(`role ${role.id}: ${errorText(error)}`);
      }
    }
  }

  /** One explore page per environment (the base branch's is the base page); returns the base page. */
  async #ensurePages(project: Project, environments: SetupEnvironment[], budget: number, by: Author, trouble: string[]): Promise<Page | null> {
    const pages = this.#ctx.services.pages;
    if (!pages) return null;
    let base: Page | null = null;
    for (const env of environments) {
      try {
        if (env.branch === project.baseBranch) {
          base = pages.update(project.id, pages.basePage(project.id).id, { title: env.title, production: env.production, url: env.url, budget });
          continue;
        }
        const existing = this.#explorePage(project.id, env.id);
        if (existing) pages.update(project.id, existing.id, { title: env.title, branch: env.branch, production: env.production, url: env.url });
        else await pages.create(project.id, { kind: "explore", slug: env.id, title: env.title, branch: env.branch, production: env.production, url: env.url }, by);
      } catch (error) {
        trouble.push(`environment ${env.id}: ${errorText(error)}`);
      }
    }
    return base;
  }

  #explorePage(projectId: Id, slug: string): Page | null {
    try {
      return this.#ctx.services.pages?.get(projectId, { kind: "explore", slug }) ?? null;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) return null;
      throw error;
    }
  }

  #seedFrontier(project: Project, base: Page, routes: SetupRoute[], initTaskId: Id | null, trouble: string[]): void {
    try {
      this.#ctx.services.pages?.reportFrontier(project.id, base.id, routes.map((r) => ({ ...(r.app ? { app: r.app } : {}), role: r.role, route: r.route, title: r.title, priority: r.priority })), "init", initTaskId);
    } catch (error) {
      trouble.push(`frontier: ${errorText(error)}`);
    }
  }

  #remember(project: Project, notes: string[], by: Author, initTaskId: Id | null, trouble: string[]): void {
    if (!notes.length) return;
    const file = memoryFile(this.#ctx.home, project.id);
    const secrets = memorySecrets(this.#ctx.home, project.id, this.#config(project.id));
    for (const text of notes) {
      try {
        addMemory(file, { text, author: by, taskId: initTaskId }, secrets);
      } catch (error) {
        trouble.push(`memory note "${text.slice(0, 40)}": ${errorText(error)}`);
        if (error instanceof HttpError && error.code === "memory_full") break;
      }
    }
  }

  async #finishInit(initTaskId: Id | null, by: Author, trouble: string[]): Promise<void> {
    const task = this.#liveInit(initTaskId);
    if (!task) return;
    try {
      await this.#ctx.services.tasks.finish(task.id, "applied", "Setup confirmed.", by);
    } catch (error) {
      trouble.push(`init task #${task.number}: ${errorText(error)}`);
    }
  }

  async #firstExplore(project: Project, base: Page | null, budget: number, by: Author, trouble: string[]): Promise<void> {
    const { tasks } = this.#ctx.services;
    try {
      // Confirming again while an explore runs does not start a second one.
      if (tasks.list(project.id).some((t) => t.kind === "explore" && !FINAL.includes(t.state))) return;
      await tasks.launch(project.id, "explore", { ...(base ? { pageId: base.id } : {}), budget }, by);
    } catch (error) {
      trouble.push(`first explore: ${errorText(error)}`);
    }
  }
}
