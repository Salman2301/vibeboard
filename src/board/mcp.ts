// MCP tools and resources for projects, the board, screens, shots and flows. Results are
// compact JSON (structuredContent) plus images where an agent needs to look.
import { readFile } from "node:fs/promises";
import type { AppConfig } from "../shared/config.ts";
import { deviceIdsOf } from "../shared/devices.ts";
import { stepsTo } from "../shared/flowsteps.ts";
import type { Board, BoardScreen, Flow, Id, Page, Project, ScreenDetail, Shot } from "../shared/types.ts";
import { parseVariant, variantKey } from "../shared/variants.ts";
import { HttpError } from "../core/context.ts";
import type { Ctx, McpCallCtx, McpContent, McpRegistry, McpToolResult } from "../core/context.ts";
import { parsePageRef } from "../pages/ref.ts";
import type { BoardServiceImpl } from "./board.ts";
import type { ImageStore } from "./images.ts";
import type { ProjectsServiceImpl } from "./projects.ts";
import { resolveVariant, variantLabel } from "./roles.ts";
import { cloneRepo, defaultCloneParent } from "./clone.ts";
import { APP_TEMPLATES } from "../shared/templates.ts";
import type { CloneState } from "../shared/templates.ts";

/** Longest side of images handed to agents (full-page web shots can be very tall). */
const MAX_IMAGE_SIDE = 2000;

export interface McpDeps {
  ctx: Ctx;
  projects: ProjectsServiceImpl;
  board: BoardServiceImpl;
  images: ImageStore;
}

export const boardUri = (slug: string): string => `vibeboard://p/${slug}/board`;
export const screenUri = (slug: string, screen: string): string => `vibeboard://p/${slug}/screens/${encodeURIComponent(screen)}`;
export const screenImageUri = (slug: string, screen: string, device?: string): string => `${screenUri(slug, screen)}/image${device ? `?device=${encodeURIComponent(device)}` : ""}`;
export const PROJECTS_URI = "vibeboard://projects";

const short = (sha: string | null | undefined): string | null => (sha ? sha.slice(0, 10) : null);

function ok(summary: string, data: Record<string, unknown>, extra: McpContent[] = []): McpToolResult {
  return { content: [{ type: "text", text: `${summary}\n\n${JSON.stringify(data, null, 2)}` }, ...extra], structuredContent: data };
}

function guarded(handler: (args: Record<string, unknown>, mc: McpCallCtx) => Promise<McpToolResult>) {
  return async (args: Record<string, unknown>, mc: McpCallCtx): Promise<McpToolResult> => {
    try {
      return await handler(args ?? {}, mc);
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
    }
  };
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

/** A `page` argument: "<kind>:<slug>", a page id, or a bare slug (an explore page's before a work page's). */
function pageNamed(ctx: Ctx, projectId: Id, arg: string): Page {
  const pages = ctx.services.pages;
  if (!pages) throw new Error("Pages are not available in this daemon.");
  const ref = parsePageRef(arg);
  if (typeof ref !== "string") return pages.get(projectId, ref);
  for (const candidate of [ref, { kind: "explore" as const, slug: ref }, { kind: "work" as const, slug: ref }]) {
    try {
      return pages.get(projectId, candidate);
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 404) throw err;
    }
  }
  throw new Error(`No page "${arg}": list_boards shows the project's pages.`);
}

function shotGit(s: Shot) {
  return {
    commit: short(s.git.committedAs ?? (s.git.dirty ? null : s.git.head)),
    head: short(s.git.head),
    branch: s.git.branch,
    uncommitted: s.git.dirty && !s.git.committedAs,
    checkout: s.git.checkout,
  };
}

function versionView(s: Shot) {
  return {
    shotId: s.id,
    version: s.version,
    label: s.label,
    createdAt: s.createdAt,
    confirmedAt: s.confirmedAt,
    diffFromPrev: s.diffFromPrev,
    git: shotGit(s),
    flaky: s.flaky || undefined,
    unexpected: s.unexpected || undefined,
    intended: s.intended ?? undefined,
    // A role variant that could not reach the screen: the picture is what that role sees instead.
    noAccess: s.access === "none" || undefined,
    size: `${s.width}x${s.height}`,
  };
}

/**
 * A screen's role variants for get_screen: the base role (the flow's own), the primary (shown and opened), the roles
 * ticked, and which variants have a shot and which of those show "no access".
 */
function variantsView(s: ScreenDetail, app: AppConfig | null) {
  const roles = s.variants;
  if (!roles) return undefined;
  // Every variant named with its role, the base's too: "desktop as admin", "desktop as member", "tablet as admin".
  const named = (key: string) => variantLabel(variantKey(parseVariant(key).device, parseVariant(key).role ?? roles.base), app) ?? key;
  const captured = ["", ...Object.keys(s.devices)].filter((key) => detailOn(s, key).current);
  return {
    base: roles.base,
    primary: roles.primary,
    ticked: roles.ticked,
    edited: roles.edited || undefined,
    // The owner's primary has no sign-in saved: the runs capture as the base (`primary`) until it has.
    ...(roles.primaryNoSignIn ? { primaryNoSignIn: roles.primaryNoSignIn } : {}),
    captured: captured.map(named),
    noAccess: captured.filter((key) => detailOn(s, key).current?.access === "none").map(named),
  };
}

/** A screen on one stored device ("" = the app's primary): ScreenDetail's own fields, or its entry in `devices`. */
export function detailOn(s: ScreenDetail, stored: string): { current: Shot | null; versions: Shot[]; candidates: ScreenDetail["candidates"]; pageShots: Shot[]; stale: boolean } {
  if (!stored) return { current: s.current, versions: s.versions, candidates: s.candidates, pageShots: s.pageShots, stale: s.primaryStale ?? s.badges.includes("stale") };
  const d = s.devices[stored];
  return d ? { current: d.current, versions: d.versions, candidates: d.candidates, pageShots: d.pageShots, stale: d.stale } : { current: null, versions: [], candidates: [], pageShots: [], stale: false };
}

/** The board in a form an agent can scan: apps → lanes → screens with version and badges (and the other devices' versions). */
export function boardOverview(board: Board) {
  const byId = new Map(board.screens.map((s) => [s.id, s]));
  const apps = new Map(board.sections.map((section) => [section.app.id, section.app]));
  const screenView = (s: BoardScreen) => {
    const primary = apps.get(s.app)?.devices?.[0];
    const others = Object.entries(s.devices ?? {});
    return {
      id: s.id,
      title: s.title,
      // The fields below are the app's primary device's; `devices` has the others (apps with devices only).
      device: primary,
      version: s.current?.version ?? null,
      versions: s.versions,
      shotId: s.current?.id ?? null,
      badges: s.badges,
      openComments: s.openComments,
      tries: s.candidates.length || undefined,
      staleBecause: s.staleBecause.length ? s.staleBecause : undefined,
      before: s.before ? { shotId: s.before.id, version: s.before.version } : undefined,
      // Role variants, when it has more than its flow's own role (their shots are in devices under "@<role>" keys).
      roles:
        s.variants && (s.variants.ticked.length > 1 || s.variants.primary !== s.variants.base || s.variants.primaryNoSignIn)
          ? { base: s.variants.base, primary: s.variants.primary, ticked: s.variants.ticked, ...(s.variants.primaryNoSignIn ? { primaryNoSignIn: s.variants.primaryNoSignIn } : {}) }
          : undefined,
      devices: others.length
        ? Object.fromEntries(
            others.map(([id, d]) => [id, { version: d.current?.version ?? null, versions: d.versions, shotId: d.current?.id ?? null, tries: d.candidates.length || undefined, stale: d.stale || undefined }]),
          )
        : undefined,
    };
  };
  return {
    project: board.project.slug,
    page: board.page ? `${board.page.kind}:${board.page.slug}` : undefined,
    lens:
      board.lens.kind === "ref"
        ? { ref: board.lens.ref, sha: short(board.lens.sha) }
        : board.lens.kind === "page"
          ? { branch: board.lens.branch, tip: short(board.lens.sha), shots: "captured on this page's worktree" }
          : "working tree",
    git: board.git ? { branch: board.git.branch, head: short(board.git.head), dirty: board.git.dirty, quality: board.git.quality } : null,
    apps: board.sections.map((section) => ({
      id: section.app.id,
      title: section.app.title,
      platform: section.app.platform,
      runner: section.app.runner,
      devices: section.app.devices,
      lanes: section.lanes.map((lane) => ({
        flow: lane.flow.id,
        name: lane.flow.name,
        removed: lane.flow.removedAt ? true : undefined,
        quarantined: lane.flow.quarantined || undefined,
        proposedBy: lane.flow.proposedBy ?? undefined,
        roles: lane.flow.roles.length ? lane.flow.roles : undefined,
        failing: lane.flow.health.failure ? `step ${lane.flow.health.failure.stepIndex + 1}: ${lane.flow.health.failure.step}` : undefined,
        screens: lane.screenIds.map((id) => byId.get(id)).filter((s): s is BoardScreen => Boolean(s)).map(screenView),
      })),
    })),
    arrows: board.edges.map((e) => `${e.from} -> ${e.to}${e.label ? ` (${e.label})` : ""}${e.crossLane ? " [cross-lane]" : ""}`),
    notes: board.notes.length,
  };
}

/** Steps shown before a screen's shot at most; a longer way in keeps its start (launch, sign-in) and its end. */
const WAY_IN_STEPS = 30;
const WAY_IN_HEAD = 5;

/**
 * How a screen is reached: its owner flow's steps up to and including the first shot of the screen (`ids`: its id and
 * the ids it was renamed from), one short line each, as the board lists them (stepsTo: only the shot's own test of a
 * spec with several). Empty when the flow's steps are not known or never shoot it.
 */
export function wayIn(flow: Pick<Flow, "steps">, ids: readonly string[]): string[] {
  const cut = stepsTo(Array.isArray(flow.steps) ? flow.steps : [], ids);
  if (cut.target < 0) return [];
  const lines = cut.steps.map((s) => s.label);
  if (lines.length <= WAY_IN_STEPS) return lines;
  const tail = WAY_IN_STEPS - WAY_IN_HEAD - 1;
  return [...lines.slice(0, WAY_IN_HEAD), `… ${lines.length - WAY_IN_HEAD - tail} more step(s)`, ...lines.slice(-tail)];
}

/** A screen's owner flow for get_screen: which file it is, whether the screen is the one it is for, and the way in. */
function ownerView(flow: Flow | undefined, screen: { id: string; aliases: string[]; flowId: string }) {
  if (!flow) return { path: screen.flowId, removed: true };
  const ids = [screen.id, ...screen.aliases];
  const target = flow.targetScreen ?? null;
  const steps = wayIn(flow, ids);
  return {
    path: flow.path,
    name: flow.name,
    targetsThis: target !== null && ids.includes(target),
    // A journey flow owns the screen on its way to another one (its target); its steps up to here are the way in.
    target: target !== null && !ids.includes(target) ? target : undefined,
    steps: steps.length ? steps : undefined,
  };
}

function flowView(f: Flow) {
  return {
    id: f.id,
    app: f.app,
    name: f.name,
    screens: f.screenIds,
    // The screen it is for (its last screenshot); a duplicate target owns nothing: that flow has the screen.
    target: f.targetScreen ?? undefined,
    duplicateOf: f.duplicateOf ?? undefined,
    watch: f.watch.length ? f.watch : undefined,
    roles: f.roles.length ? f.roles : undefined,
    quarantined: f.quarantined,
    proposedBy: f.proposedBy,
    health: {
      lastStatus: f.health.lastStatus,
      lastRunAt: f.health.lastRunAt,
      passRate: f.health.passRate,
      flaky: f.health.flaky,
      consecutiveFailures: f.health.consecutiveFailures,
      failure: f.health.failure,
    },
  };
}

export function registerBoardMcp(mcp: McpRegistry, deps: McpDeps): void {
  const { ctx, projects, board, images } = deps;

  const pngContent = async (projectId: string, hash: string): Promise<McpContent> => ({
    type: "image",
    data: (await images.scaled(projectId, hash, MAX_IMAGE_SIDE)).toString("base64"),
    mimeType: "image/png",
  });

  const projectView = async (p: Project) => {
    const s = await projects.summary(p.id);
    return {
      slug: s.slug,
      name: s.name,
      root: s.root,
      apps: s.apps.map((a) => `${a.id} (${a.platform}, ${a.runner})`),
      branch: s.branch,
      dirty: s.dirty,
      screens: s.screens,
      openComments: s.openComments,
      tasksWorking: s.tasksWorking,
      tasksReview: s.tasksReview,
      failingFlows: s.failingFlows,
      unexpectedChanges: s.unexpectedChanges,
      runsActive: s.runsActive,
      configError: s.configError,
    };
  };

  const appOf = (projectId: Id, appId: string): AppConfig | null => projects.lastGoodConfig(projectId)?.apps[appId] ?? null;

  /**
   * The stored key a `device` argument names on the app ("" = its primary device, also without the argument); a role
   * variant as "mobile@member" or "@member" (the primary device as member).
   */
  const deviceOf = (projectId: Id, appId: string, arg: unknown): string => {
    const id = str(arg);
    if (!id) return "";
    const app = appOf(projectId, appId);
    const stored = resolveVariant(app, id);
    if (stored === null) throw new Error(`No device "${id}" on ${appId}${app ? `: it captures ${deviceIdsOf(app).join(", ") || "one device"}` : ""}.`);
    return stored;
  };

  /** The stored key of a screen's variant: `device` (a key itself, maybe), as `role` when given (the base: plain). */
  const variantOf = (projectId: Id, s: ScreenDetail, device: unknown, role: unknown): string => {
    const stored = deviceOf(projectId, s.app, device);
    const asked = str(role)?.toLowerCase();
    if (!asked) return stored;
    if (!s.variants) throw new Error(`${s.id} has no role variants: its flow signs in as no single role.`);
    return variantKey(parseVariant(stored).device, asked, s.variants.base);
  };

  const projectArg = { type: "string", description: "Project slug or id. Default: the project of the current directory." };
  const deviceArg = { type: "string", description: "A device of the screen's app (desktop, tablet, mobile or a custom one; board_overview lists an app's devices). Default: the app's first device." };
  const pageArg = { type: "string", description: "A page of the project (list_boards): its slug (\"staging\", \"pr-2035\") or \"<kind>:<slug>\". Default: the base page (the main checkout)." };

  // ---------------------------------------------------------------- projects

  mcp.tool({
    name: "list_projects",
    title: "List projects",
    description: "Every project (git repo) registered in vibeboard, with its apps, branch, screens, open comments and failing flows.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded(async () => {
      const list = await Promise.all(projects.list().map(projectView));
      return ok(list.length ? `${list.length} project(s).` : "No projects yet: add one with add_project.", { projects: list });
    }),
  });

  mcp.tool({
    name: "add_project",
    title: "Add a project",
    description:
      "Register a git repository: a local root, or a repo to clone first (a GitHub URL, owner/repo, a git URL, or a template id from list_templates). The clone's remote is origin when the user can push to it, else upstream (someone else's repo and templates), which vibeboard never pushes to. Detects apps and e2e flows (Maestro .maestro dirs, Playwright) and writes vibeboard.config.json when the repo has none. Adding an already registered repo returns it.",
    inputSchema: {
      type: "object",
      properties: {
        root: { type: "string", description: "Absolute path of the repository root." },
        repo: { type: "string", description: "Instead of root: a GitHub URL, owner/repo, git URL or template id to clone." },
        folder: { type: "string", description: "With repo: the absolute folder the clone goes into (default: where most projects live, else ~/vibeboard-apps)." },
        name: { type: "string", description: "Display name (default: from package.json or the folder)." },
        commitConfig: { type: "boolean", description: "Commit the vibeboard.config.json vibeboard writes, on the checked-out branch (default: true for a clone, false for a local root)." },
      },
    },
    annotations: { destructiveHint: false, idempotentHint: true },
    handler: guarded(async (args, mc) => {
      let root = str(args.root);
      const repo = str(args.repo);
      if (!root && repo) {
        const template = APP_TEMPLATES.find((t) => t.id === repo);
        const folder = str(args.folder) ?? defaultCloneParent(projects.list().map((p) => p.root), ctx.home);
        const onProgress = (clone: CloneState) => {
          mc.progress(clone.progress ?? 0, 1, `clone: ${clone.stage}`);
          ctx.bus.emit({ type: "clone.progress", clone });
        };
        root = (await cloneRepo(template?.repo ?? repo, folder, { onProgress })).root;
      }
      if (!root) throw new Error("root or repo is required");
      const project = await projects.add({ root, name: str(args.name), commitConfig: typeof args.commitConfig === "boolean" ? args.commitConfig : !str(args.root) && !!repo });
      const flows = board.flows(project.id);
      return ok(`Added ${project.name} (/p/${project.slug}/board).`, { project: await projectView(project), flows: flows.map((f) => f.id), configError: project.configError });
    }),
  });

  mcp.tool({
    name: "list_templates",
    title: "List app templates",
    description: "Open-source full-stack apps vibeboard was tested on end to end. Add one with add_project and its id as repo.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded(async () => ok(`${APP_TEMPLATES.length} template(s).`, { templates: APP_TEMPLATES })),
  });

  mcp.tool({
    name: "project_overview",
    title: "Project overview",
    description: "One project at a glance: apps, branch, counts (screens, open comments, tasks, failing flows, unexpected changes) and its flows' health.",
    inputSchema: { type: "object", properties: { project: projectArg } },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const flows = board.flows(project.id);
      const failing = flows.filter((f) => f.health.failure && !f.quarantined).map((f) => ({ flow: f.id, step: f.health.failure?.step, message: f.health.failure?.message }));
      return ok(`${project.name}: ${flows.length} flow(s), ${failing.length} failing.`, { ...(await projectView(project)), flows: flows.map((f) => ({ id: f.id, name: f.name, status: f.health.lastStatus, quarantined: f.quarantined })), failing });
    }),
  });

  // ---------------------------------------------------------------- board

  mcp.tool({
    name: "board_overview",
    title: "Board overview",
    description:
      "The project's board: apps (sections) → lanes (flows) → screens with their current version, badges (uncommitted, stale, new, try-ready, unexpected, from-base, failing, flaky, proposed) and open comment counts. With page: that page's board (an environment branch's captures, or an issue/PR's screens).",
    inputSchema: { type: "object", properties: { project: projectArg, page: pageArg } },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const name = str(args.page);
      const page = name ? pageNamed(ctx, project.id, name) : null;
      const pages = ctx.services.pages;
      const view = boardOverview(page && pages ? await pages.board(project.id, page.id) : await board.board(project.id));
      const screens = view.apps.reduce((n, a) => n + a.lanes.reduce((m, l) => m + l.screens.length, 0), 0);
      return ok(`${project.name}${page ? ` · ${page.title}` : ""}: ${view.apps.length} app(s), ${screens} screen(s).`, view);
    }),
  });

  mcp.tool({
    name: "board_at",
    title: "Board at a ref",
    description: "Time travel: the board as it was at a commit, branch or tag (each screen shows the newest version captured at that ref or before it).",
    inputSchema: { type: "object", properties: { project: projectArg, ref: { type: "string", description: "Commit, branch or tag." } }, required: ["ref"] },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const ref = str(args.ref);
      if (!ref) throw new Error("ref is required");
      const view = boardOverview(await board.board(project.id, { ref }));
      return ok(`${project.name} at ${ref}.`, view);
    }),
  });

  mcp.tool({
    name: "get_screen",
    title: "Get a screen",
    description:
      "A screen on one device with its current shot, badges, open comments, tries waiting for review and every version (with git info: commit or uncommitted, branch). " +
      "`flow` is the flow that owns it (only its shots are versions): its file, whether the screen is the one it is for, and its steps up to the screen's screenshot (how the screen is reached). " +
      "Each device of a screen (desktop, tablet, mobile) has its own versions: `devices` lists the ones it was captured on. " +
      "A screen whose flow signs in as one role has role variants: `variants` gives the flow's own role (base), the primary role (shown by default), the roles ticked, which variants were captured and which show no access (the role cannot reach the screen); pick one with `role`. " +
      "Includes the current screenshot unless include_image is false.",
    inputSchema: {
      type: "object",
      properties: {
        project: projectArg,
        screen: { type: "string", description: "Screen id (or an old id it was renamed from)." },
        device: deviceArg,
        role: { type: "string", description: "A role the screen is captured as (variants.ticked): that role's variant on `device`. Default: the flow's own role." },
        include_image: { type: "boolean", description: "Attach the current screenshot (default true)." },
        ref: { type: "string", description: "Show the screen as of this commit, branch or tag." },
        page: { ...pageArg, description: `${pageArg.description} On an environment page, current is that page's capture and pageShots its captures.` },
      },
      required: ["screen"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const id = str(args.screen);
      if (!id) throw new Error("screen is required");
      const name = str(args.page);
      const page = name ? pageNamed(ctx, project.id, name) : null;
      const s = await board.screenFor(project.id, id, null, { ref: str(args.ref), pageId: page?.id });
      const stored = variantOf(project.id, s, args.device, args.role);
      const app = appOf(project.id, s.app);
      const on = detailOn(s, stored);
      const device = variantLabel(stored, app);
      const captured = ["", ...Object.keys(s.devices)];
      const data = {
        id: s.id,
        title: s.title,
        app: s.app,
        flow: ownerView(board.flows(project.id).find((f) => f.id === s.flowId), s),
        route: s.route,
        aliases: s.aliases,
        device: device ?? undefined,
        badges: s.badges,
        staleBecause: s.staleBecause,
        stale: stored ? on.stale : undefined,
        openComments: s.openComments,
        current: on.current ? versionView(on.current) : null,
        versions: on.versions.map(versionView),
        tries: on.candidates.map((c) => ({ shotId: c.id, task: c.taskNumber, taskId: c.taskId, try: c.iteration })),
        pageShots: on.pageShots.length ? on.pageShots.map(versionView) : undefined,
        devices:
          device || captured.length > 1
            ? Object.fromEntries(
                captured.map((d) => [
                  variantLabel(d, app) ?? "primary",
                  { version: detailOn(s, d).current?.version ?? null, shotId: detailOn(s, d).current?.id ?? null, ...(detailOn(s, d).current?.access === "none" ? { noAccess: true } : {}) },
                ]),
              )
            : undefined,
        variants: variantsView(s, app),
        removed: s.removedAt ? true : undefined,
      };
      const extra = args.include_image !== false && on.current ? [await pngContent(project.id, on.current.imageHash)] : [];
      const where = page && !page.base ? ` on ${page.title}` : "";
      const current = on.current;
      const shown = current ? (current.version != null ? `, v${current.version}` : `, captured${where} ${current.createdAt}`) : where ? `, not captured${where} yet` : ", never captured";
      return ok(`${s.title} (${s.id})${device ? ` on ${device}` : ""}${shown}.`, data, extra);
    }),
  });

  mcp.tool({
    name: "get_shot",
    title: "Get a shot",
    description: "One screenshot by id (a version, a try or a tainted capture) with its device, capture geometry and git state; includes the image unless include_image is false.",
    inputSchema: { type: "object", properties: { shot_id: { type: "string" }, include_image: { type: "boolean", description: "Default true." } }, required: ["shot_id"] },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded(async (args) => {
      const id = str(args.shot_id);
      if (!id) throw new Error("shot_id is required");
      const shot = board.shot(id);
      const device = variantLabel(shot.device, appOf(shot.projectId, shot.app));
      const data = {
        ...versionView(shot),
        screen: shot.screenId,
        app: shot.app,
        device: device ?? undefined,
        capture: shot.capture ?? undefined,
        kind: shot.kind,
        state: shot.state,
        tainted: shot.tainted,
        taskId: shot.taskId,
        try: shot.iteration,
        runId: shot.runId,
      };
      const extra = args.include_image !== false ? [await pngContent(shot.projectId, shot.imageHash)] : [];
      return ok(`Shot ${shot.id} of ${shot.screenId}${device ? ` on ${device}` : ""}${shot.version ? ` (v${shot.version})` : ""}.`, data, extra);
    }),
  });

  mcp.tool({
    name: "compare_shots",
    title: "Compare two shots",
    description: "Pixel diff of two shots: the % of pixels that changed and a diff image (changed pixels in red over a faded copy). Compare shots of the same device: other devices lay the screen out differently.",
    inputSchema: { type: "object", properties: { a: { type: "string", description: "Shot id (before)." }, b: { type: "string", description: "Shot id (after)." } }, required: ["a", "b"] },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded(async (args) => {
      const a = str(args.a);
      const b = str(args.b);
      if (!a || !b) throw new Error("a and b are required");
      const result = await board.compare(a, b);
      const shot = board.shot(a);
      const other = board.shot(b);
      const path = images.diffPath(shot.projectId, `${a}-${other.id}`);
      const diff = await readFile(path);
      const name = (s: Shot) => variantLabel(s.device, appOf(s.projectId, s.app)) ?? "the app's one device";
      // Two devices lay a screen out differently: their diff measures the layouts, not a change. Two roles on one
      // device see different content: their diff is what one role sees and the other does not.
      const sameDevice = parseVariant(shot.device).device === parseVariant(other.device).device;
      const across =
        shot.device === other.device
          ? ""
          : sameDevice
            ? ` They are different roles' variants (${name(shot)}, ${name(other)}): the difference is what one role sees and the other does not.`
            : ` They are on different devices (${name(shot)}, ${name(other)}): most of that is layout, not a change.`;
      const data = across ? { ...result, devices: { a: name(shot), b: name(other) } } : result;
      return ok(`${result.percent}% of pixels changed.${across}`, data, [{ type: "image", data: diff.toString("base64"), mimeType: "image/png" }]);
    }),
  });

  // ---------------------------------------------------------------- flows

  mcp.tool({
    name: "list_flows",
    title: "List flows",
    description: "The project's e2e flows (lanes): file path, app, screens in order, the screen each is for (target; duplicateOf when another flow made for it came first), watch globs, quarantine and health.",
    inputSchema: { type: "object", properties: { project: projectArg } },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const flows = board.flows(project.id).map(flowView);
      return ok(`${flows.length} flow(s).`, { flows });
    }),
  });

  mcp.tool({
    name: "flow_health",
    title: "Flow health",
    description: "Pass rate over the last 10 runs, flakiness, consecutive failures and the current failure (step, message, since which commit) for one flow or all of them, failing first.",
    inputSchema: { type: "object", properties: { project: projectArg, flow: { type: "string", description: "Flow id (its repo-relative path). Default: all flows." } } },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const id = str(args.flow);
      let flows = board.flows(project.id);
      if (id) {
        flows = flows.filter((f) => f.id === id);
        if (flows.length === 0) throw new Error(`No flow "${id}"`);
      }
      const view = flows
        .map((f) => ({ flow: f.id, name: f.name, quarantined: f.quarantined, ...flowView(f).health }))
        .sort((x, y) => Number(Boolean(y.failure)) - Number(Boolean(x.failure)) || y.consecutiveFailures - x.consecutiveFailures);
      const failing = view.filter((v) => v.failure && !v.quarantined).length;
      return ok(`${failing} of ${view.length} flow(s) failing.`, { flows: view });
    }),
  });

  mcp.tool({
    name: "quarantine_flow",
    title: "Quarantine a flow",
    description: "Quarantine a flow (or release it with quarantined: false): a quarantined flow is not recaptured automatically and its failures do not mark screens failing.",
    inputSchema: { type: "object", properties: { project: projectArg, flow: { type: "string" }, quarantined: { type: "boolean", description: "Default true." } }, required: ["flow"] },
    annotations: { destructiveHint: false, idempotentHint: true },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const id = str(args.flow);
      if (!id) throw new Error("flow is required");
      const flow = board.updateFlow(project.id, id, { quarantined: args.quarantined !== false });
      return ok(`${flow.name} is ${flow.quarantined ? "quarantined" : "no longer quarantined"}.`, flowView(flow));
    }),
  });

  mcp.tool({
    name: "set_screen_roles",
    title: "Set a screen's roles",
    description:
      "Which roles a screen is captured as (its role variants) and which one it shows by default and opens. Only for screens whose flow signs in as exactly one role (get_screen shows `variants`): " +
      "the flow then also runs as each ticked role on the app's first device, and as the primary role on every device. roles are account ids; omit roles (or null) to follow the flow's `vibeboard-roles:` header again.",
    inputSchema: {
      type: "object",
      properties: {
        project: projectArg,
        screen: { type: "string", description: "Screen id (or an old id it was renamed from)." },
        roles: { type: ["array", "null"], items: { type: "string" }, description: "The roles to capture, e.g. [\"admin\", \"member\"]. Omit or null: the flow's header decides." },
        primary_role: { type: ["string", "null"], description: "The role shown by default and opened: one of roles (or the flow's own). Omit or null: the flow's own role." },
      },
      required: ["screen"],
    },
    annotations: { destructiveHint: false, idempotentHint: true },
    handler: guarded(async (args, mc) => {
      const project = mc.project(args.project);
      const id = str(args.screen);
      if (!id) throw new Error("screen is required");
      if (args.roles != null && (!Array.isArray(args.roles) || args.roles.some((r) => typeof r !== "string"))) throw new Error("roles must be a list of role ids");
      const roles = Array.isArray(args.roles) ? args.roles.map((r) => String(r).trim().toLowerCase()) : null;
      const screen = board.setScreenRoles(project.id, id, { roles, primaryRole: str(args.primary_role)?.toLowerCase() ?? null });
      const variants = (await board.screen(project.id, screen.id)).variants;
      return ok(`${screen.title} is captured as ${variants?.ticked.join(", ") ?? "its flow's role"}${variants ? `, ${variants.primary} first` : ""}.`, { screen: screen.id, roles: screen.roles, primaryRole: screen.primaryRole, variants });
    }),
  });

  // ---------------------------------------------------------------- resources

  mcp.resource({
    uri: PROJECTS_URI,
    name: "projects",
    title: "Projects",
    description: "Every registered project with its counts.",
    mimeType: "application/json",
    async read(uri) {
      const list = await Promise.all(projects.list().map(projectView));
      return [{ uri, mimeType: "application/json", text: JSON.stringify({ projects: list }, null, 2) }];
    },
  });

  mcp.resource({
    uri: "vibeboard://p/{project}/board",
    name: "board",
    title: "Board",
    description: "A project's board: apps, lanes, screens with versions and badges.",
    mimeType: "application/json",
    async list() {
      return projects.list().map((p) => ({ uri: boardUri(p.slug), name: `${p.name} board`, mimeType: "application/json" }));
    },
    async read(uri, params) {
      const project = projects.get(params.project);
      return [{ uri, mimeType: "application/json", text: JSON.stringify(boardOverview(await board.board(project.id)), null, 2) }];
    },
  });

  mcp.resource({
    uri: "vibeboard://p/{project}/screens/{screen}",
    name: "screen",
    title: "Screen",
    description: "A screen with its versions (git info per version), badges and tries; `devices` has the same for its other devices; `owner` is the flow that records it and its steps up to it.",
    mimeType: "application/json",
    async read(uri, params) {
      const project = projects.get(params.project);
      const s = await board.screen(project.id, params.screen);
      const devices = Object.fromEntries(Object.entries(s.devices).map(([d, on]) => [d, { ...on, versions: on.versions.map(versionView) }]));
      const owner = ownerView(board.flows(project.id).find((f) => f.id === s.flowId), s);
      return [{ uri, mimeType: "application/json", text: JSON.stringify({ ...s, versions: s.versions.map(versionView), devices, owner }, null, 2) }];
    },
  });

  mcp.resource({
    uri: "vibeboard://p/{project}/screens/{screen}/image{?device}",
    name: "screen-image",
    title: "Screen image",
    description: "The current screenshot of a screen (PNG), on its app's first device or on ?device=.",
    mimeType: "image/png",
    async read(uri, params) {
      const project = projects.get(params.project);
      const s = await board.screen(project.id, params.screen);
      const stored = deviceOf(project.id, s.app, params.device);
      const current = detailOn(s, stored).current;
      if (!current) throw new Error(`${s.id} has never been captured${stored ? ` on ${stored}` : ""}`);
      return [{ uri, mimeType: "image/png", blob: (await readFile(images.imagePath(project.id, current.imageHash))).toString("base64") }];
    },
  });

  mcp.resource({
    uri: "vibeboard://p/{project}/shots/{shot}.png",
    name: "shot-image",
    title: "Shot image",
    description: "One screenshot by shot id (PNG).",
    mimeType: "image/png",
    async read(uri, params) {
      const project = projects.get(params.project);
      const shot = board.shot(params.shot);
      if (shot.projectId !== project.id) throw new Error(`No shot ${params.shot} in ${project.slug}`);
      return [{ uri, mimeType: "image/png", blob: (await readFile(images.imagePath(project.id, shot.imageHash))).toString("base64") }];
    },
  });
}
