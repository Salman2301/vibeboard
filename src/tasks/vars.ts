// Prompt variables built from real data: the project and its config, the commented shot and
// screen, flows, failures and runs, and the design canvas's frames (design and build threads). Every template gets
// the common block.
import { HttpError } from "../core/context.ts";
import type { Ctx, PromptVars } from "../core/context.ts";
import { designDevice, type DesignBuildScope, type DesignFrame, type DesignFrameExport, type DesignPlatform } from "../shared/design.ts";
import type { VibeBoardConfig } from "../shared/config.ts";
import { appDevices, deviceName } from "../shared/devices.ts";
import { splitCount, splitPlan } from "../shared/flowsteps.ts";
import { deviceOf, parseVariant } from "../shared/variants.ts";
import type { Comment, ComponentTarget, FrontierItem, Flow, Id, Page, Project, ProjectSetup, PromptName, Reply, RoleMerge, Run, ScreenRoles, Shot } from "../shared/types.ts";
import { accountEnvNames, accountsFile, listAccounts } from "../runner/accounts.ts";
import { isProductionData } from "../setup/store.ts";
import { signUpBlock } from "../runner/signup.ts";
import { localEnvOf, seedEnvFile } from "../setup/seed.ts";
import { SEED_EMAIL_DOMAIN, SEED_PASSWORD_MIN, seedEmail, seedRoles, type SeedLocalEnv } from "../shared/seed.ts";
import { listMemory, memoryFile } from "./memory.ts";
import { LAUNCH_YAML, launchPath, SHOT_TS, shotPath } from "./helpers-text.ts";
import { componentChain, describeAnnotation, describeComponent, describeElement, firstLine, pinWhere, short, taskBranch } from "./naming.ts";
import { describeContext, type DescribedContext } from "./context.ts";
import { DEFAULT_BUDGET } from "./explore.ts";

/** The parts of a task a prompt needs (a real task, or the one a preview would create). */
export interface TaskIdentity {
  id: string;
  number: number;
  branch: string | null;
  targetBranch: string;
}

export interface CaptureFailure {
  reason: string;
  flow: string | null;
  step: string | null;
  flows: string[];
  logTail: string;
}

const LOG_TAIL_LINES = 40;

/** Every prompt of a project whose setup says its data is production data carries this (vars.productionData). */
export const PRODUCTION_DATA =
  "Production data: this project's app runs against production data, also on this machine. Only sign in and look: never create, edit, delete, send or pay, in flows or by hand, and never run seeds, resets or migrations against its database.";

/** Prompts of a project that allows fresh test accounts carry this (vars.signUp). */
export const SIGN_UP =
  "Fresh test accounts are allowed for sign-up and onboarding journeys only (flows named `signup-*` or `onboarding-*`). Such a flow signs up with the env vars VB_SIGNUP_EMAIL, VB_SIGNUP_PASSWORD and VB_SIGNUP_NAME (vibeboard gives every run its own values and deletes the account afterwards); never type any other address. When the stack has an inbox, VB_MAIL_API is its base URL (Mailpit: /api/v1/messages, MailHog: /api/v2/messages) for a confirmation mail. Every other flow still signs in as a role.";

/** What an explore task was launched with (see ./explore.ts). */
export interface ExploreInput {
  budget: number | null;
  roles: string[];
  frontier: FrontierItem[];
  page: Page | null;
}

/** A build thread takes at most this many frames. */
export const MAX_BUILD_FRAMES = 24;
/** Each frame's HTML in a build prompt is cut after this many characters (the agent reads the rest with design_read_frame). */
export const MAX_BUILD_HTML = 40_000;
/** The design prompt lists at most this many of the other frames on the canvas. */
const MAX_EXISTING_FRAMES = 100;

/**
 * What a design or build thread was started with (kept with its launch args). design: the frames to rework, the
 * platform and device of new frames. build: the frames, the scope, the owner's notes, the frames' screen ids (the
 * turn-end capture's asked screens) and the apps they build into, as of the launch.
 */
export interface StoredDesign {
  frameIds: string[];
  platform?: DesignPlatform;
  device?: string | null;
  scope?: DesignBuildScope;
  notes?: string;
  screenIds?: string[];
  apps?: string[];
}

/** The project app a frame builds into: its own appId when the config has it, else the first app of its platform; null when none runs on it. */
export function designApp(config: VibeBoardConfig | null, frame: Pick<DesignFrame, "appId" | "platform">): string | null {
  const apps = config?.apps ?? {};
  if (frame.appId && apps[frame.appId]) return frame.appId;
  return Object.entries(apps).find(([, a]) => a.platform === frame.platform)?.[0] ?? null;
}

/** A frame's HTML for a build prompt, cut after `max` characters (at a tag end when one is close). */
export function capHtml(html: string, max = MAX_BUILD_HTML): { html: string; truncated: boolean } {
  if (html.length <= max) return { html, truncated: false };
  const cut = html.slice(0, max);
  const tagEnd = cut.lastIndexOf(">");
  return { html: tagEnd >= max - 2000 ? cut.slice(0, tagEnd + 1) : cut, truncated: true };
}

export interface HealInput {
  reason: string;
  lastError: string | null;
  failure: { flow: string | null; step: string | null; message: string | null } | null;
  logTail: string;
  lastMessage: string | null;
  attempt: number;
  maxAttempts: number;
  request: string | null;
}

export class PromptVarsBuilder {
  readonly #ctx: Ctx;

  constructor(ctx: Ctx) {
    this.#ctx = ctx;
  }

  config(projectId: Id): VibeBoardConfig | null {
    try {
      return this.#ctx.services.projects.config(projectId);
    } catch {
      return null;
    }
  }

  common(project: Project, task: TaskIdentity): PromptVars {
    const config = this.config(project.id);
    return {
      project: { name: project.name, slug: project.slug, root: project.root },
      task: { id: task.id, number: task.number, branch: task.branch ?? "", target: task.targetBranch },
      vibeboard: { origin: this.#ctx.origin, cli: `vibeboard capture --task ${task.id}` },
      typecheck: config?.agent?.typecheck ?? "",
      instructions: config?.agent?.instructions ?? "",
      apps: Object.entries(config?.apps ?? {}).map(([id, a]) => ({ id, title: a.title, platform: a.platform, runner: a.runner, flowsDir: a.flowStore ?? a.flowsDir })),
      // Empty for a project whose apps name no devices: its prompts say nothing about devices, as before them.
      devices: [...new Set(Object.values(config?.apps ?? {}).flatMap((a) => appDevices(a)?.map((d) => d.id) ?? []))].join(", "),
      accounts: this.accounts(project.id, config),
      memory: this.memory(project.id),
      productionData: isProductionData(this.setup(project.id)) ? PRODUCTION_DATA : "",
      signUp: this.signUp(project.id),
      station: this.station(task.id),
    };
  }

  /** What working in a station means for the agent (installs, the branch, the caches); "" for a thread in its own worktree. */
  station(taskId: Id): string {
    let rec: { slot: number; state: string } | null = null;
    try {
      rec = this.#ctx.services.runner.stations?.record(taskId) ?? null;
    } catch {
      return "";
    }
    if (!rec || rec.state !== "attached") return "";
    return `Your worktree is station ${rec.slot + 1}, a checkout vibeboard keeps warm: its dependencies are installed, and captures run right there, on your code as it is. Run an install only when you change the dependencies (in the foreground, never while a capture runs), stay on your branch, and leave node_modules, a virtualenv (.venv) and the build caches in place.`;
  }

  /** The sign-up rule (Setup → Sign-ins), or "" while fresh test accounts are off or refused. */
  signUp(projectId: Id): string {
    return signUpBlock(this.#ctx, projectId) === null ? SIGN_UP : "";
  }

  /** The project's setup (roles, environments, budget, production data); null without the setup module. */
  setup(projectId: Id): ProjectSetup | null {
    try {
      return this.#ctx.services.setup?.get(projectId) ?? null;
    } catch {
      return null;
    }
  }

  /** The page a shot was captured on (another environment's worktree), null for the main checkout's shots. */
  page(projectId: Id, pageId: Id | null | undefined): Page | null {
    if (!pageId) return null;
    try {
      return this.#ctx.services.pages?.get(projectId, pageId) ?? null;
    } catch {
      return null;
    }
  }

  /** Project memory: what the owner and earlier agents learned about the project, one note each. */
  memory(projectId: Id): PromptVars[] {
    try {
      return listMemory(memoryFile(this.#ctx.home, projectId)).map((n) => ({ id: n.id, text: n.text, source: n.source }));
    } catch {
      return [];
    }
  }

  /** The roles flows sign in as, without credentials: id, title, description, apps, env var names, saved or not. */
  accounts(projectId: Id, config: VibeBoardConfig | null): PromptVars[] {
    try {
      return listAccounts(config, accountsFile(this.#ctx.home, projectId)).map((a) => ({
        id: a.id,
        title: a.title,
        description: a.description,
        apps: a.apps.join(", "),
        emailVar: a.env.email,
        passwordVar: a.env.password,
        ready: a.ready,
      }));
    } catch {
      return [];
    }
  }

  app(projectId: Id, appId: string | null | undefined): PromptVars {
    const app = appId ? this.config(projectId)?.apps[appId] : undefined;
    if (!app || !appId) return {};
    return { id: appId, title: app.title, platform: app.platform, runner: app.runner, flowsDir: app.flowStore ?? app.flowsDir };
  }

  flows(projectId: Id): Flow[] {
    try {
      return this.#ctx.services.board.flows(projectId).filter((f) => !f.removedAt);
    } catch {
      return [];
    }
  }

  /**
   * Runner kinds, existing flows (with the screen each targets) and the helper files, for explore, new-flow and
   * split-flow. With an app id, the runner kinds and helper paths are that app's alone.
   */
  helpers(projectId: Id, appId: string | null = null): PromptVars {
    const all = this.config(projectId)?.apps ?? {};
    const apps = appId && all[appId] ? [all[appId]] : Object.values(all);
    const maestro = apps.find((a) => a.runner === "maestro");
    const playwright = apps.find((a) => a.runner === "playwright");
    return {
      maestro: Boolean(maestro),
      playwright: Boolean(playwright),
      flows: this.flows(projectId).map((f) => ({ path: f.path, app: f.app, name: f.name, screens: f.screenIds.join(", "), target: f.targetScreen ?? "" })),
      helpers: {
        launchYaml: LAUNCH_YAML.trim(),
        launchPath: launchPath(maestro?.flowsDir ?? ".maestro"),
        shotTs: SHOT_TS.trim(),
        shotPath: shotPath(playwright?.flowsDir ?? "e2e"),
      },
    };
  }

  shot(shotId: Id | null | undefined): Shot | null {
    if (!shotId) return null;
    try {
      return this.#ctx.services.board.shot(shotId);
    } catch {
      return null;
    }
  }

  imagePath(projectId: Id, hash: string | null | undefined): string {
    return hash ? this.#ctx.services.board.imagePath(projectId, hash) : "";
  }

  /** `/api/p/<p>/images/<hash>.png` → the image's path on disk. */
  imagePathFromUrl(projectId: Id, url: string | null | undefined): string {
    const hash = url ? /images\/([0-9a-zA-Z]+)\.png/.exec(url)?.[1] : null;
    return this.imagePath(projectId, hash);
  }

  /**
   * The screen of a shot (or of a note-less screen id): `version` is the shot's, `device` names the shot's device
   * when the app has devices ("" otherwise), `role` the role a role-variant shot was taken as ("" for the flow's own
   * role) and `viewport` is the size it was captured at, when known.
   */
  async screenVars(projectId: Id, screenId: string | null, version: number | null, shot: Shot | null = null): Promise<{ screen: PromptVars; flow: PromptVars; appId: string | null }> {
    if (!screenId) return { screen: {}, flow: {}, appId: null };
    const viewport = shot?.capture ? `${shot.capture.viewport.w}×${shot.capture.viewport.h}` : "";
    try {
      const screen = await this.#ctx.services.board.screen(projectId, screenId);
      const flow = this.flows(projectId).find((f) => f.id === screen.flowId);
      const { device, role } = shot ? this.variant(projectId, shot.app, shot.device, screen.variants) : { device: "", role: "" };
      return {
        screen: { id: screen.id, title: screen.title, route: screen.route ?? "", version: version ?? "", app: screen.app, device, role, viewport },
        flow: flow ? { path: flow.path, name: flow.name } : {},
        appId: screen.app,
      };
    } catch {
      const { device, role } = parseVariant(shot?.device ?? "");
      return { screen: { id: screenId, title: screenId, route: "", version: version ?? "", device, role: role ?? "", viewport }, flow: {}, appId: null };
    }
  }

  /** A stored device as prompts name it ("desktop", "mobile"); null for an app with one device. */
  deviceName(projectId: Id, appId: string | null | undefined, stored: string | null | undefined): string | null {
    return deviceName(appId ? this.config(projectId)?.apps[appId] : null, deviceOf(stored ?? ""));
  }

  /**
   * A stored variant key (src/shared/variants.ts) as prompts name it: the device ("desktop"; "" for an app with one
   * device) and the role it was captured as ("member"). The flow's own role is named too on a screen shown as
   * several roles (`variants`), so a prompt always says whose view a comment is on; elsewhere it is "". The device
   * alone is what the capture tool takes: a screen's role variants are captured with it.
   */
  variant(projectId: Id, appId: string | null | undefined, stored: string | null | undefined, variants?: ScreenRoles | null): { device: string; role: string } {
    const role = parseVariant(stored ?? "").role ?? (variants && severalRoles(variants) ? variants.base : "");
    return { device: this.deviceName(projectId, appId, stored) ?? "", role };
  }

  async commentVars(project: Project, task: TaskIdentity, comment: Comment, opts: { others?: Comment[]; annotatedPath?: string | null } = {}): Promise<PromptVars> {
    const shot = this.shot(comment.shotId);
    const screenId = comment.screenId ?? shot?.screenId ?? null;
    const { screen, flow, appId } = await this.screenVars(project.id, screenId, shot?.version ?? null, shot);
    const pinned = Boolean(screenId);
    const roles = new Map<string, Promise<ScreenRoles | null>>();
    const page = this.page(project.id, shot?.pageId);
    return {
      ...this.common(project, task),
      comment: { id: comment.id, number: comment.number, text: comment.text, author: comment.author.name },
      screen,
      flow,
      app: this.app(project.id, shot?.app ?? appId),
      screenshot: { path: this.imagePath(project.id, shot?.imageHash), annotated: Boolean(opts.annotatedPath) },
      pin: pinned ? { x: round(comment.x), y: round(comment.y), where: pinWhere(comment.x, comment.y), element: describeElement(comment.target) } : {},
      component: componentVars(pinned ? comment.target?.about : null),
      annotations: comment.annotations.map((a) => ({ description: describeAnnotation(a), color: a.color })),
      attachments: comment.attachments.map((a) => ({ name: a.name })),
      replies: threadSoFar(comment),
      otherComments: await Promise.all(
        (opts.others ?? []).map(async (c) => ({ id: c.id, number: c.number, screen: c.screenId ?? "", ...(await this.#commentVariant(project.id, c, roles)), text: c.text, element: describeElement(c.target), component: describeComponent(c.target?.about) })),
      ),
      shot: shot ? { branch: shot.git.branch ?? "", head: short(shot.git.head), dirty: shot.git.dirty } : {},
      // A shot from another environment's page: the task forks from the base page's pick of the screen instead.
      environment: page ? { title: page.title, branch: page.branch ?? shot?.git.branch ?? "" } : {},
    };
  }

  /**
   * A pin's device by name ("" for notes and apps with one device) and the role variant it is on (as variant() names
   * it). `cache`: the screens' roles read so far, by screen id.
   */
  async #commentVariant(projectId: Id, comment: Comment, cache = new Map<string, Promise<ScreenRoles | null>>()): Promise<{ device: string; role: string }> {
    if (!comment.screenId || comment.device === null) return { device: "", role: "" };
    const screenId = comment.screenId;
    if (!cache.has(screenId)) cache.set(screenId, this.#ctx.services.board.screen(projectId, screenId).then((s) => s.variants ?? null, () => null));
    return this.variant(projectId, this.shot(comment.shotId)?.app, comment.device, await cache.get(screenId));
  }

  /** `newComment`: the comment itself was added to the task (a pin on its try, say), not a reply to one it has. */
  async replyVars(project: Project, task: TaskIdentity, comment: Comment, reply: Pick<Reply, "author" | "text">, opts: { newComment?: boolean } = {}): Promise<PromptVars> {
    return {
      ...this.common(project, task),
      comment: { id: comment.id, number: comment.number, text: comment.text, author: comment.author.name },
      screen: { id: comment.screenId ?? "", ...(await this.#commentVariant(project.id, comment)) },
      reply: { author: reply.author.name, text: reply.text },
      newComment: !!opts.newComment,
    };
  }

  /** Explore: the budget, the frontier items to take first, the roles to cover and the environment (the base page). */
  exploreVars(project: Project, task: TaskIdentity, request: string, input: Partial<ExploreInput> = {}): PromptVars {
    const setup = this.setup(project.id);
    const only = input.roles ?? [];
    const roles = (setup?.roles ?? []).filter((r) => !only.length || only.includes(r.id));
    const branch = input.page?.branch ?? project.baseBranch;
    return {
      ...this.common(project, task),
      ...this.helpers(project.id),
      request,
      budget: input.budget ?? setup?.budget ?? DEFAULT_BUDGET,
      frontier: (input.frontier ?? []).map((i) => ({ id: i.id, app: i.app, role: i.role, route: i.route, title: i.title, reason: i.reason ?? "", priority: i.priority })),
      roles: roles.map((r) => ({ id: r.id, title: r.title, description: r.description, public: r.public, home: r.home ?? "", signIn: r.signIn ?? "", accountHint: r.accountHint ?? "" })),
      rolesOnly: only.length > 0,
      environment: { title: input.page?.title ?? branch, branch, url: input.page?.url ?? "" },
      environments: (setup?.environments ?? []).filter((e) => e.branch !== branch).map((e) => ({ title: e.title, branch: e.branch, production: e.production, url: e.url ?? "" })),
    };
  }

  /** Project setup: what the agent submits, and the setup confirmed so far (when it runs again). */
  initVars(project: Project, task: TaskIdentity): PromptVars {
    const setup = this.setup(project.id);
    return {
      ...this.common(project, task),
      baseBranch: project.baseBranch,
      submitCli: `vibeboard setup submit --task ${task.id} <file.json>`,
      current: setup?.confirmedAt
        ? { roles: setup.roles.map((r) => `${r.title} (${r.id})`).join(", "), environments: setup.environments.map((e) => `${e.title} (${e.branch}${e.production ? ", production" : ""})`).join(", "), budget: setup.budget }
        : {},
    };
  }

  /** Auto-seed (Setup → Sign-ins): the signed-in roles to create accounts for, their suggested emails and the local environment. */
  seedVars(project: Project, task: TaskIdentity, request = "", localEnv: SeedLocalEnv | null = localEnvOf(this.#ctx, project.id)): PromptVars {
    const saved = new Map(this.accounts(project.id, this.config(project.id)).map((a) => [a.id as string, a]));
    return {
      ...this.common(project, task),
      request,
      roles: seedRoles(this.setup(project.id)).map((r) => {
        const account = saved.get(r.id);
        const env = accountEnvNames(r.id);
        return {
          id: r.id,
          title: r.title || r.id,
          description: r.description,
          home: r.home ?? "",
          signIn: r.signIn ?? "",
          accountHint: r.accountHint ?? "",
          email: seedEmail(r.id),
          emailVar: env.email,
          passwordVar: env.password,
          hasAccount: account?.ready === true,
        };
      }),
      localEnv: localEnv?.description ?? "",
      // The generated sign-ins (written when the task starts): the agent loads it, never reads it out.
      envFile: seedEnvFile(this.#ctx.home, project.id),
      emailDomain: SEED_EMAIL_DOMAIN,
      passwordMin: SEED_PASSWORD_MIN,
    };
  }

  newFlowVars(project: Project, task: TaskIdentity, request: string, appId: string | null): PromptVars {
    const apps = Object.keys(this.config(project.id)?.apps ?? {});
    return { ...this.common(project, task), ...this.helpers(project.id), request, app: this.app(project.id, appId ?? (apps.length === 1 ? apps[0] : null)) };
  }

  /**
   * Split a journey flow into one flow per screen: its screens in order, each with the file its own flow goes in
   * (named after the screen id) or, when another flow targets that screen already, that flow (splitPlan: an applied
   * flow, or one this task proposed; another task's proposal may be discarded and leave the screen with no flow);
   * its steps as the board reads them; and the files it runs (the sign-in and setup the new flows share).
   */
  splitFlowVars(project: Project, task: TaskIdentity, flow: Flow, request: string): PromptVars {
    const app = this.config(project.id)?.apps[flow.app];
    const dir = (app ? (app.flowStore ?? app.flowsDir) : flow.path.slice(0, flow.path.lastIndexOf("/"))).replace(/\/+$/, "");
    const suffix = flowSuffix(flow.path, app?.runner);
    const screens = splitPlan(flow, this.flows(project.id), task.id).map(({ screenId: id, targetedBy }) => {
      const file = targetedBy ? "" : `${dir ? `${dir}/` : ""}${id}${suffix}`;
      // A journey already named after one of its screens becomes that screen's flow: it is trimmed, not deleted.
      return { id, file, targetedBy: targetedBy?.path ?? "", current: file === flow.path };
    });
    return {
      ...this.common(project, task),
      ...this.helpers(project.id, flow.app),
      flow: { path: flow.path, name: flow.name, roles: flow.roles.join(", ") },
      app: this.app(project.id, flow.app),
      screens,
      screenCount: screens.length,
      keepsPath: screens.some((s) => s.current),
      // No steps (a file the parser could not read): the prompt sends the agent to the file alone. A spec of several
      // tests lists each test's steps in turn (its hooks' first): the prompt marks where the next one starts afresh.
      steps: flow.steps.map((s, i) => ({ label: s.label, file: s.file ?? "", shot: s.kind === "shot", freshTest: i > 0 && s.test !== flow.steps[i - 1].test })),
      deps: flow.deps.map((path) => ({ path })),
      request,
    };
  }

  /**
   * Merge role screens into one with role variants (decision 12): the member screens in order (the first is the
   * base: the new flow signs in as its role), each with the flow that owns it; the one flow to write for `into`
   * (named after it, next to the base member's flow, with that flow's suffix), the roles its `vibeboard-roles`
   * header lists, the base role's env var names, the files the member flows run (the sign-in to reuse), and the
   * member flows to delete once it passes (or, for a flow that shoots other screens too, to keep without the
   * member screen's screenshot).
   */
  async mergeRolesVars(project: Project, task: TaskIdentity, merge: RoleMerge, request: string): Promise<PromptVars> {
    const flows = this.flows(project.id);
    const merged = new Set([merge.into, ...merge.members.map((m) => m.screenId)]);
    const members = await Promise.all(
      merge.members.map(async (m) => {
        const screen = await this.#ctx.services.board.screen(project.id, m.screenId).catch(() => null);
        return { ...m, screen, flow: ownerFlow(flows, m.screenId, screen?.flowId) };
      }),
    );
    const baseFlow = members[0]?.flow ?? members.find((m) => m.flow)?.flow ?? null;
    const appId = baseFlow?.app ?? members[0]?.screen?.app ?? null;
    const app = appId ? this.config(project.id)?.apps[appId] : undefined;
    const dir = (app ? (app.flowStore ?? app.flowsDir) : (baseFlow?.path.slice(0, baseFlow.path.lastIndexOf("/")) ?? "")).replace(/\/+$/, "");
    const file = `${dir ? `${dir}/` : ""}${merge.into}${flowSuffix(baseFlow?.path ?? "", app?.runner)}`;
    const owned = [...new Map(members.flatMap((m) => (m.flow ? [[m.flow.id, m.flow] as const] : []))).values()].filter((f) => f.path !== file);
    const othersOf = (f: Flow) => f.screenIds.filter((id) => !merged.has(id));
    const roles = [...new Set(merge.members.map((m) => m.role))];
    const env = accountEnvNames(roles[0] ?? "");
    return {
      ...this.common(project, task),
      ...this.helpers(project.id, appId),
      merge: { into: merge.into, reason: merge.reason, base: roles[0] ?? "", roles: roles.join(", "), emailVar: env.email, passwordVar: env.password },
      members: members.map((m, i) => ({ screenId: m.screenId, role: m.role, base: i === 0, title: m.screen?.title ?? m.screenId, route: m.screen?.route ?? "", flow: m.flow?.path ?? "" })),
      app: this.app(project.id, appId),
      file,
      rewrites: members.some((m) => m.flow?.path === file),
      remove: owned.filter((f) => !othersOf(f).length).map((f) => ({ path: f.path })),
      trim: owned.filter((f) => othersOf(f).length > 0).map((f) => ({ path: f.path, screens: f.screenIds.filter((id) => merged.has(id)).join(", "), others: othersOf(f).join(", ") })),
      deps: [...new Set(owned.concat(baseFlow ? [baseFlow] : []).flatMap((f) => f.deps ?? []))].map((path) => ({ path })),
      request,
    };
  }

  fixFlowVars(project: Project, task: TaskIdentity, flow: Flow, request: string): PromptVars {
    const failure = flow.health.failure;
    const lastRun = this.#lastRun(project.id, flow.id);
    return {
      ...this.common(project, task),
      flow: { path: flow.path, name: flow.name },
      app: this.app(project.id, flow.app),
      failure: failure
        ? {
            step: failure.step,
            stepIndex: failure.stepIndex || "",
            stepCount: failure.stepCount ?? "",
            message: failure.message,
            since: short(failure.since),
            image: this.imagePathFromUrl(project.id, failure.imageUrl),
          }
        : {},
      logTail: lastRun ? lastRun.logTail.slice(-LOG_TAIL_LINES).join("\n") : "",
      request,
    };
  }

  async regressionVars(project: Project, task: TaskIdentity, after: Shot, request: string): Promise<PromptVars> {
    const { screen, flow } = await this.screenVars(project.id, after.screenId, after.version, after);
    const before = await this.previousVersion(project.id, after);
    return {
      ...this.common(project, task),
      screen,
      flow,
      app: this.app(project.id, after.app),
      before: before ? { path: this.imagePath(project.id, before.imageHash), version: before.version ?? "" } : {},
      after: { path: this.imagePath(project.id, after.imageHash), version: after.version ?? "", commit: short(after.git.committedAs ?? after.git.head) },
      change: { percent: after.diffFromPrev == null ? "" : Math.round(after.diffFromPrev * 10) / 10 },
      request,
    };
  }

  rebaseVars(project: Project, task: TaskIdentity, input: { targetSha: string; behindBy: number; conflicts: string[]; n: number }): PromptVars {
    return { ...this.common(project, task), targetSha: short(input.targetSha), behindBy: input.behindBy, single: input.behindBy === 1, conflicts: input.conflicts.map((path) => ({ path })), try: { n: input.n } };
  }

  /** A task from the task bar: the request and what was attached (see ./context.ts). */
  askVars(project: Project, task: TaskIdentity, input: { request: string; author: string; context: DescribedContext }): PromptVars {
    return {
      ...this.common(project, task),
      request: input.request,
      author: input.author,
      context: input.context.blocks.map((b) => ({ kind: b.kind, title: b.title, text: b.text })),
      screenIds: input.context.screenIds.map((id) => `"${id}"`).join(", "),
      images: input.context.images.map((i) => ({ name: i.name })),
    };
  }

  /** The project's design canvas frames ([] without the design module or on an error). */
  designFrames(projectId: Id): DesignFrame[] {
    try {
      return this.#ctx.services.design?.list(projectId) ?? [];
    } catch {
      return [];
    }
  }

  /**
   * The AI designer (design thread): the request, the platform and device new frames get, the frames to rework and the
   * other frames on the canvas (frames that went away are left out), and what was attached.
   */
  designVars(project: Project, task: TaskIdentity, input: { request: string; author: string; design: StoredDesign; context: DescribedContext }): PromptVars {
    const all = this.designFrames(project.id);
    const byId = new Map(all.map((f) => [f.id, f]));
    const rework = input.design.frameIds.map((id) => byId.get(id)).filter((f): f is DesignFrame => f !== undefined);
    const taken = new Set(rework.map((f) => f.id));
    const others = all.filter((f) => !taken.has(f.id));
    const preset = designDevice(input.design.device);
    return {
      ...this.common(project, task),
      request: input.request,
      author: input.author,
      design: {
        platform: input.design.platform ?? rework[0]?.platform ?? "web",
        device: preset ? `${preset.label} (${preset.width}×${preset.height})` : "",
        frames: rework.map((f) => ({ id: f.id, name: f.name, screenId: f.screenId, platform: f.platform, width: f.width, height: f.height })),
        existing: others.slice(0, MAX_EXISTING_FRAMES).map((f) => ({ id: f.id, name: f.name, kind: f.kind, screen: f.kind === "screen", screenId: f.screenId, platform: f.platform })),
        existingMore: Math.max(0, others.length - MAX_EXISTING_FRAMES),
      },
      context: input.context.blocks.map((b) => ({ kind: b.kind, title: b.title, text: b.text })),
      images: input.context.images.map((i) => ({ name: i.name })),
    };
  }

  /**
   * Build: the frames as the design module exports them (frames deleted since the launch are left out; none left is
   * an error), each with the app it builds into, its navigation with frame names, its element specs and its HTML
   * (capped at MAX_BUILD_HTML), the scope, the owner's notes, and everything a change (ask) gets.
   */
  buildVars(project: Project, task: TaskIdentity, input: { author: string; design: StoredDesign; context: DescribedContext }): PromptVars {
    const design = this.#ctx.services.design;
    const all = this.designFrames(project.id);
    const known = new Set(all.map((f) => f.id));
    const ids = input.design.frameIds.filter((id) => known.has(id));
    if (!design || !ids.length) throw new HttpError(409, "The frames to build are no longer on the design canvas.", "frames_gone");
    const frames = design.exportFrames(project.id, ids);
    const scope = input.design.scope ?? "ui";
    return {
      ...this.common(project, task),
      request: input.design.notes ?? "",
      author: input.author,
      design: this.#buildDesign(project.id, frames, all, scope),
      context: input.context.blocks.map((b) => ({ kind: b.kind, title: b.title, text: b.text })),
      images: input.context.images.map((i) => ({ name: i.name })),
    };
  }

  /** The `design.*` variables of a build prompt. */
  #buildDesign(projectId: Id, frames: DesignFrameExport[], all: DesignFrame[], scope: DesignBuildScope): PromptVars {
    const config = this.config(projectId);
    const byId = new Map(all.map((f) => [f.id, f]));
    const target = (to: string): string => {
      if (to === "back") return "back";
      const frame = byId.get(to);
      return frame ? `${frame.name} (@${frame.screenId})` : to;
    };
    const screenIds = [...new Set(frames.map((f) => f.screenId))];
    return {
      scope,
      scopeFull: scope === "full",
      count: frames.length,
      screenIds: screenIds.map((id) => `"${id}"`).join(", "),
      frames: frames.map((f) => {
        const appId = designApp(config, f);
        const app = appId ? config?.apps[appId] : undefined;
        const preset = designDevice(f.device);
        const { html, truncated } = capHtml(f.html);
        return {
          id: f.id,
          name: f.name,
          screenId: f.screenId,
          platform: f.platform,
          deviceLabel: preset?.label ?? "Custom size",
          width: f.width,
          height: f.height,
          appId: appId ?? "",
          appTitle: app?.title ?? "",
          runner: app?.runner ?? "",
          flowsDir: app ? (app.flowStore ?? app.flowsDir) : "",
          route: f.route ?? "",
          start: f.start,
          notes: f.notes,
          links: f.links.map((l) => ({ from: l.from, nodeId: l.nodeId, to: target(l.to), transition: l.transition })),
          specs: f.specs.map((s) => ({ nodeId: s.nodeId, name: s.name, role: s.spec.role ?? "", action: s.spec.action ?? "", data: s.spec.data ?? "", notes: s.spec.notes ?? "", component: s.component ?? "" })),
          components: f.components.join(", "),
          html,
          htmlTruncated: truncated,
        };
      }),
    };
  }

  healVars(project: Project, task: TaskIdentity & { title: string }, input: HealInput): PromptVars {
    return {
      ...this.common(project, task),
      task: { id: task.id, number: task.number, branch: task.branch ?? "", target: task.targetBranch, title: task.title },
      reason: input.reason,
      lastError: input.lastError ?? "",
      failure: { flow: input.failure?.flow ?? "", step: input.failure?.step ?? "", message: input.failure?.message ?? "" },
      logTail: input.logTail,
      lastMessage: input.lastMessage ?? "",
      attempt: input.attempt,
      maxAttempts: input.maxAttempts || "",
      request: input.request ?? "",
    };
  }

  captureFailedVars(project: Project, task: TaskIdentity, failure: CaptureFailure, attempt: number, maxAttempts: number, commentId: Id | null): PromptVars {
    return {
      ...this.common(project, task),
      reason: failure.reason,
      failure: { flow: failure.flow ?? "", step: failure.step ?? "" },
      flows: failure.flows.join(", "),
      logTail: failure.logTail,
      attempt,
      maxAttempts,
      comment: commentId ? { id: commentId } : {},
    };
  }

  /** The version before `shot` on its screen and device (null for a first version). */
  async previousVersion(projectId: Id, shot: Shot): Promise<Shot | null> {
    try {
      const screen = await this.#ctx.services.board.screen(projectId, shot.screenId);
      const versions = shot.device ? (screen.devices[shot.device]?.versions ?? []) : screen.versions;
      const older = versions.filter((v) => v.version != null && v.id !== shot.id && (shot.version == null || (v.version as number) < shot.version));
      older.sort((a, b) => (b.version as number) - (a.version as number));
      return older[0] ?? null;
    } catch {
      return null;
    }
  }

  /** The board's first Merge as role variants suggestion, for previews (null when there is none). */
  #suggestedMerge(projectId: Id): RoleMerge | null {
    try {
      return this.#ctx.services.board.roleMerges(projectId)[0] ?? null;
    } catch {
      return null;
    }
  }

  #lastRun(projectId: Id, flowId: string): Run | null {
    try {
      return this.#ctx.services.runner.runs(projectId, { flowId, limit: 1 })[0] ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Variables for the Prompts editor's live preview: the real comment when given (else the newest open
   * one), the project's real apps and flows, and the task the send would create.
   */
  async previewVars(name: PromptName, projectId: Id, commentId: Id | null, nextNumber: number): Promise<PromptVars> {
    const { comments, projects } = this.#ctx.services;
    const project = projects.get(projectId);
    const comment = commentId ? comments.get(commentId) : (comments.list(projectId, { status: "open", approval: "approved" })[0] ?? null);
    const shot = this.shot(comment?.shotId);
    const task: TaskIdentity = {
      id: "(assigned when sent)",
      number: nextNumber,
      branch: taskBranch(comment?.screenId ?? name, nextNumber),
      targetBranch: shot?.git.branch ?? project.baseBranch,
    };
    const flows = this.flows(projectId);
    switch (name) {
      case "comment":
        return comment ? this.commentVars(project, task, comment) : this.common(project, task);
      case "reply": {
        if (!comment) return this.common(project, task);
        const last = [...comment.replies].reverse().find((r) => r.approval === "approved" && r.author.kind !== "system");
        return this.replyVars(project, task, comment, last ?? { author: comment.author, text: "" });
      }
      case "explore":
        return this.exploreVars(project, task, "");
      case "new-flow":
        return this.newFlowVars(project, task, "", null);
      case "split-flow": {
        const flow = flows.find((f) => splitCount(splitPlan(f, flows)) >= 2) ?? flows[0];
        return flow ? this.splitFlowVars(project, task, flow, "") : this.common(project, task);
      }
      case "merge-roles": {
        const merge = this.#suggestedMerge(projectId);
        return merge ? this.mergeRolesVars(project, task, merge, "") : this.common(project, task);
      }
      case "fix-flow": {
        const flow = flows.find((f) => f.health.failure) ?? flows[0];
        return flow ? this.fixFlowVars(project, task, flow, "") : this.common(project, task);
      }
      case "regression":
        return shot ? this.regressionVars(project, task, shot, "") : this.common(project, task);
      case "rebase":
        return this.rebaseVars(project, task, { targetSha: shot?.git.head ?? "", behindBy: 0, conflicts: [], n: 1 });
      case "capture-failed":
        return this.captureFailedVars(project, task, { reason: "", flow: null, step: null, flows: [], logTail: "" }, 1, 2, comment?.id ?? null);
      case "ask":
      case "question": {
        const refs = [...(comment?.screenId ? [{ kind: "screen" as const, id: comment.screenId }] : []), ...flows.slice(0, 1).map((f) => ({ kind: "flow" as const, id: f.id }))];
        return this.askVars(project, task, { request: "", author: "Owner", context: await describeContext(this.#ctx, project, refs) });
      }
      case "heal":
        return this.healVars(project, { ...task, title: comment ? firstLine(comment.text, 64) : "" }, { reason: "", lastError: null, failure: null, logTail: "", lastMessage: null, attempt: 1, maxAttempts: this.#ctx.services.settings.get().t3.maxHealAttempts, request: null });
      case "init":
        return this.initVars(project, task);
      case "seed":
        return this.seedVars(project, task);
      case "design": {
        const first = this.designFrames(projectId)[0];
        const platform = first?.platform ?? "web";
        return this.designVars(project, task, { request: "", author: "Owner", design: { frameIds: [], platform, device: first?.device ?? null }, context: EMPTY_CONTEXT });
      }
      case "build": {
        const screens = this.designFrames(projectId).filter((f) => f.kind === "screen").slice(0, 3);
        if (!screens.length) return { ...this.common(project, task), request: "", author: "Owner", design: { scope: "ui", scopeFull: false, count: 0, screenIds: "", frames: [] } };
        try {
          return this.buildVars(project, task, { author: "Owner", design: { frameIds: screens.map((f) => f.id), scope: "ui", notes: "" }, context: EMPTY_CONTEXT });
        } catch {
          return this.common(project, task);
        }
      }
    }
  }
}

/** The `component.*` variables of a comment about a React component; {} when it is about an element only. */
function componentVars(c: ComponentTarget | null | undefined): PromptVars {
  if (!c) return {};
  return { name: c.name, source: c.source ?? "", chain: componentChain(c), instances: c.instanceCount, only: c.scope === "type", description: describeComponent(c) };
}

const round = (n: number): number => Math.round(n * 10) / 10;

/** Nothing attached (previews). */
const EMPTY_CONTEXT: DescribedContext = { blocks: [], screenIds: [], flowIds: [], images: [] };

/** A screen shown as more than its flow's own role: another role ticked, or another primary. */
const severalRoles = (v: ScreenRoles): boolean => v.primary !== v.base || v.ticked.some((r) => r !== v.base);

/** The flow that owns a screen: the board's owner, else the one that targets it, else the first that takes it. */
function ownerFlow(flows: Flow[], screenId: string, flowId: string | null | undefined): Flow | null {
  return flows.find((f) => f.id === flowId) ?? flows.find((f) => f.targetScreen === screenId && !f.duplicateOf) ?? flows.find((f) => f.screenIds.includes(screenId)) ?? null;
}

/**
 * The file suffix of a flow (`.spec.ts`, `.test.ts`, `.yaml`), so the flows a split writes match the same discovery
 * globs as the journey; the runner's usual one when the path has none.
 */
export function flowSuffix(path: string, runner: string | undefined): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return /(?:\.(?:spec|test|e2e))?\.[a-z]+$/i.exec(name)?.[0] ?? (runner === "maestro" ? ".yaml" : ".spec.ts");
}

/** Approved replies by people and agents (vibeboard's own system notes are left out). */
function threadSoFar(comment: Comment): PromptVars[] {
  return comment.replies.filter((r) => r.approval === "approved" && r.author.kind !== "system").map((r) => ({ author: r.author.name, text: r.text }));
}
