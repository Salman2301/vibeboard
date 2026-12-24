// HTTP routes of the board module (projects, config, board, images, git, flows), matching
// web/src/api/client.ts. Guests get the board and images of their projects, never paths,
// git internals, logs or config.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { pipeline } from "node:stream/promises";
import type { VibeBoardConfig } from "../shared/config.ts";
import type { Author, Id, Project, ProjectSummary, Task, Viewer } from "../shared/types.ts";
import { HttpError } from "../core/context.ts";
import type { Ctx, RequestCtx, Router } from "../core/context.ts";
import { parsePageRef } from "../pages/ref.ts";
import type { BoardServiceImpl } from "./board.ts";
import type { GitServiceImpl } from "./git.ts";
import { realpathOr } from "./git.ts";
import type { ImageStore } from "./images.ts";
import { iconDataUrl, iconFile, iconMime } from "./icon.ts";
import { isHash, MAX_VARIANT_FOLD, MAX_VARIANT_WIDTH } from "./images.ts";
import { ensureDemoRepo } from "./demo.ts";
import { cancelClone, cloneRepo, defaultCloneParent, runningClones } from "./clone.ts";
import { APP_TEMPLATES } from "../shared/templates.ts";
import { importFlowBoard } from "./import-flowboard.ts";
import { guestProject, guestShot } from "./lens.ts";
import type { ProjectsServiceImpl } from "./projects.ts";

export interface RouteDeps {
  ctx: Ctx;
  projects: ProjectsServiceImpl;
  git: GitServiceImpl;
  board: BoardServiceImpl;
  images: ImageStore;
}

const IMMUTABLE = "public, max-age=31536000, immutable";

const isGuest = (viewer: Viewer): boolean => viewer.role === "guest";

function ownerAuthor(viewer: Viewer): Author {
  return { kind: "owner", name: viewer.name || "Owner" };
}

function stringField(body: unknown, key: string, required: boolean): string | undefined {
  const value = body && typeof body === "object" ? (body as Record<string, unknown>)[key] : undefined;
  if (value === undefined || value === null) {
    if (required) throw new HttpError(400, `${key} is required`, "invalid_body");
    return undefined;
  }
  if (typeof value !== "string" || (required && !value.trim())) throw new HttpError(400, `${key} must be a string`, "invalid_body");
  return value;
}

/** A positive whole number of px from the query (at most `max`); null when absent. */
function sizeParam(value: string | null, name: string, max: number): number | null {
  if (value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new HttpError(400, `${name} must be a whole number of px from 1 to ${max}`, "invalid_query");
  return n;
}

function forViewer<T extends Project>(project: T, viewer: Viewer): T {
  return isGuest(viewer) ? guestProject(project) : project;
}

/** Stream a PNG with an ETag (content-addressed files never change). */
async function sendPng(rc: RequestCtx, path: string, etag: string, cache: string): Promise<void> {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) throw new HttpError(404, "Image not found", "image_not_found");
  const tag = `"${etag}"`;
  if (rc.req.headers["if-none-match"] === tag) {
    rc.res.writeHead(304, { etag: tag, "cache-control": cache });
    rc.res.end();
    return;
  }
  rc.res.writeHead(200, { "content-type": "image/png", "content-length": String(info.size), etag: tag, "cache-control": cache, "x-content-type-options": "nosniff" });
  if (rc.req.method === "HEAD") {
    rc.res.end();
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(path);
    stream.on("error", reject);
    stream.on("end", () => resolve());
    stream.pipe(rc.res);
  });
}

export function registerBoardRoutes(router: Router, deps: RouteDeps): void {
  const { ctx, projects, git, board, images } = deps;

  const summaries = async (list: Project[], viewer: Viewer): Promise<ProjectSummary[]> => {
    const all = await Promise.all(list.map((p) => projects.summary(p.id)));
    return all.map((p) => forViewer(p, viewer));
  };

  // ---------------------------------------------------------------- projects

  router.get(
    "/api/projects",
    (rc) => {
      const visible = projects.list().filter((p) => rc.viewer.projectIds === "all" || rc.viewer.projectIds.includes(p.id));
      return summaries(visible, rc.viewer);
    },
    { access: "viewer" },
  );

  router.post("/api/projects", async (rc) => {
    const body = await rc.body<{ root?: unknown; name?: unknown; config?: unknown; commitConfig?: unknown }>();
    const root = stringField(body, "root", true) as string;
    const name = stringField(body, "name", false);
    const config = body?.config === undefined || body?.config === null ? undefined : (body.config as VibeBoardConfig);
    return projects.add({ root, name, config, commitConfig: body?.commitConfig === true });
  });

  router.post("/api/projects/detect", async (rc) => {
    const root = stringField(await rc.body(), "root", true) as string;
    return projects.detect(root);
  });

  const cloneParent = () => defaultCloneParent(projects.list().map((p) => p.root), ctx.home);

  // What Add project starts with: the tested templates, the folder clones go into by default, and the clones under
  // way (the page was reloaded during one).
  router.get("/api/templates", async () => ({ templates: APP_TEMPLATES, cloneParent: cloneParent(), cloning: runningClones() }));

  // Clone a pasted repository or a template (see clone.ts); the web then detects it. Answers when the clone is whole;
  // clone.progress events tell how far it is.
  router.post("/api/projects/clone", async (rc) => {
    const body = await rc.body();
    return cloneRepo(stringField(body, "repo", true) as string, stringField(body, "parent", false) ?? cloneParent(), { onProgress: (clone) => ctx.bus.emit({ type: "clone.progress", clone }) });
  });

  router.post("/api/projects/clone/cancel", async (rc) => {
    const body = await rc.body();
    return { cancelled: cancelClone(stringField(body, "repo", true) as string, stringField(body, "parent", false) ?? cloneParent()) };
  });

  // Home's "Try the demo project": the bundled demo app as a git repo under <home>/demo/pulse, added (or the
  // project it already is). The web then runs its flows, as after adding any project.
  router.post("/api/demo", async () => projects.add({ root: await ensureDemoRepo(ctx.home) }));

  // Repos the owner can add: T3 projects (and the repos behind T3 threads) not on the board yet, each with its logo.
  const unaddedRepos = async (): Promise<{ t3ProjectId: string; title: string; root: string }[]> => {
    const active = new Set(projects.list().map((p) => p.root));
    const t3 = ctx.services.t3;
    if (!t3) return [];
    const found = new Map<string, { t3ProjectId: string; title: string; root: string }>();
    for (const p of t3.projects()) {
      if (!p?.workspaceRoot) continue;
      const root = realpathOr(p.workspaceRoot);
      if (!active.has(root)) found.set(root, { t3ProjectId: p.id, title: p.title || basename(root), root });
    }
    if (found.size) return [...found.values()];
    // Fallback: the repos behind the T3 threads' worktrees.
    for (const thread of t3.threads()) {
      if (!thread.worktreePath) continue;
      const loc = await git.locate(thread.worktreePath).catch(() => null);
      if (!loc || active.has(loc.mainRoot) || found.has(loc.mainRoot)) continue;
      found.set(loc.mainRoot, { t3ProjectId: "", title: basename(loc.mainRoot), root: loc.mainRoot });
    }
    return [...found.values()];
  };

  router.get("/api/projects/candidates", async () => {
    const repos = await unaddedRepos();
    return Promise.all(repos.map(async (repo) => ({ ...repo, icon: await iconDataUrl(repo.root).catch(() => null) })));
  });

  router.get("/api/p/:project", async (rc) => forViewer(await projects.summary(rc.project().id), rc.viewer), { access: "viewer" });

  router.patch("/api/p/:project", async (rc) => {
    const body = (await rc.body<Record<string, unknown>>()) ?? {};
    const patch: Partial<Pick<Project, "name" | "icon" | "color" | "baseBranch">> = {};
    for (const key of ["name", "icon", "color", "baseBranch"] as const) {
      if (body[key] === undefined) continue;
      if (key === "icon" && body[key] === null) patch.icon = null;
      else patch[key] = stringField(body, key, true) as string;
    }
    return projects.update(rc.project().id, patch);
  });

  // The project's logo (its `icon`, a repo-relative path): streamed from the checkout, never outside it.
  router.get(
    "/api/p/:project/icon",
    async (rc) => {
      const project = rc.project();
      const path = project.icon ? await iconFile(project.root, project.icon) : null;
      if (!path) throw new HttpError(404, "No icon", "no_icon");
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) throw new HttpError(404, "No icon", "no_icon");
      rc.res.writeHead(200, {
        "content-type": iconMime(path),
        "content-length": String(info.size),
        // The file can change on disk (a new logo): revalidate instead of caching it for long.
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff",
        // An SVG loaded as a document must not run script.
        "content-security-policy": "default-src 'none'; sandbox",
      });
      if (rc.req.method === "HEAD") {
        rc.res.end();
        return undefined;
      }
      await pipeline(createReadStream(path), rc.res);
      return undefined;
    },
    { access: "viewer" },
  );

  router.delete("/api/p/:project", (rc) => {
    projects.remove(rc.project().id);
    return { ok: true };
  });

  router.get("/api/p/:project/config", (rc) => projects.configState(rc.project().id));

  router.put("/api/p/:project/config", async (rc) => {
    const config = await rc.body<VibeBoardConfig>();
    await projects.writeConfig(rc.project().id, config);
    return { ok: true };
  });

  router.post("/api/p/:project/import/flow-board", async (rc) => {
    const project = rc.project();
    const dir = stringField(await rc.body(), "dir", true) as string;
    return importFlowBoard({ ctx, images, config: projects.lastGoodConfig(project.id), resolveScreen: (pid, id) => board.resolveScreen(pid, id) }, project, dir);
  });

  // ---------------------------------------------------------------- board, screens, images

  router.get("/api/p/:project/board", (rc) => {
    const ref = rc.query.get("ref");
    return ref ? board.boardFor(rc.project().id, { ref }, rc.viewer) : board.sharedBoard(rc.project().id, rc.viewer);
  }, { access: "viewer" });

  router.get(
    "/api/p/:project/screens/:screen",
    (rc) => {
      const project = rc.project();
      const page = rc.query.get("page");
      return board.screenFor(project.id, rc.params.screen, rc.viewer, { ref: rc.query.get("ref") ?? undefined, pageId: page ? pageIdFor(ctx, project, page, rc.viewer) : undefined });
    },
    { access: "viewer" },
  );

  router.get(
    "/api/p/:project/images/:file",
    async (rc) => {
      const project = rc.project();
      const hash = rc.params.file.replace(/\.png$/, "");
      if (!isHash(hash)) throw new HttpError(404, "Image not found", "image_not_found");
      // ?w= (px, the widest wanted) and ?fold= (image px from the top): a card loads the part it shows at its size.
      const width = sizeParam(rc.query.get("w"), "w", MAX_VARIANT_WIDTH);
      const fold = sizeParam(rc.query.get("fold"), "fold", MAX_VARIANT_FOLD);
      if (width === null && fold === null) {
        await sendPng(rc, images.imagePath(project.id, hash), hash, IMMUTABLE);
        return undefined;
      }
      const path = await images.variant(project.id, hash, { width, fold }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") throw new HttpError(404, "Image not found", "image_not_found");
        throw err;
      });
      const etag = path === images.imagePath(project.id, hash) ? hash : `${hash}-${basename(path, ".png")}`;
      await sendPng(rc, path, etag, IMMUTABLE);
      return undefined;
    },
    { access: "viewer" },
  );

  router.get(
    "/api/p/:project/diffs/:file",
    async (rc) => {
      const project = rc.project();
      const name = rc.params.file.replace(/\.png$/, "");
      let path: string;
      try {
        path = images.diffPath(project.id, name);
      } catch {
        throw new HttpError(404, "Diff not found", "diff_not_found");
      }
      // Shot ids name the pair; a guest may only fetch diffs of this project's shots.
      const [a, b] = name.split(/-(?=[^-]+$)/);
      const ra = safeShot(board, a);
      const rb = safeShot(board, b);
      if (!ra || !rb || ra.projectId !== project.id || rb.projectId !== project.id) throw new HttpError(404, "Diff not found", "diff_not_found");
      await sendPng(rc, path, name, IMMUTABLE);
      return undefined;
    },
    { access: "viewer" },
  );

  router.get(
    "/api/p/:project/compare",
    async (rc) => {
      const project = rc.project();
      const a = rc.query.get("a");
      const b = rc.query.get("b");
      if (!a || !b) throw new HttpError(400, "a and b (shot ids) are required", "invalid_query");
      for (const id of [a, b]) if (board.shot(id).projectId !== project.id) throw new HttpError(404, `No shot "${id}" in this project`, "shot_not_found");
      return board.compare(a, b);
    },
    { access: "viewer" },
  );

  // Role variants (decisions 9-12): the owner's ticks and primary role of a screen, and the screens to merge as variants.
  router.put("/api/p/:project/screens/:screen/roles", async (rc) => {
    const body = await rc.body<{ roles?: unknown; primaryRole?: unknown }>();
    if (!body || typeof body !== "object") throw new HttpError(400, "Send {roles, primaryRole}", "invalid_body");
    const roles = body.roles ?? null;
    const primaryRole = body.primaryRole ?? null;
    if (roles !== null && (!Array.isArray(roles) || roles.some((r) => typeof r !== "string"))) throw new HttpError(400, "roles must be a list of role ids or null", "invalid_body");
    if (primaryRole !== null && typeof primaryRole !== "string") throw new HttpError(400, "primaryRole must be a role id or null", "invalid_body");
    return board.setScreenRoles(rc.project().id, rc.params.screen, { roles: roles as string[] | null, primaryRole: primaryRole as string | null });
  });

  router.get("/api/p/:project/role-merges", (rc) => board.roleMerges(rc.project().id));

  router.post("/api/p/:project/positions", async (rc) => {
    const body = await rc.body<{ positions?: Record<string, { x: number; y: number } | null> }>();
    board.savePositions(rc.project().id, body?.positions ?? {});
    return { ok: true };
  });

  router.get(
    "/api/p/:project/shots/:shot",
    (rc) => {
      const project = rc.project();
      let shot;
      try {
        shot = board.shot(rc.params.shot);
      } catch {
        throw new HttpError(404, "Shot not found.", "not_found");
      }
      if (shot.projectId !== project.id) throw new HttpError(404, "Shot not found.", "not_found");
      return rc.viewer.role === "guest" ? guestShot(shot) : shot;
    },
    { access: "viewer" },
  );

  router.post("/api/p/:project/shots/:shot/intended", async (rc) => {
    const project = rc.project();
    const body = await rc.body<{ intended?: unknown }>();
    if (typeof body?.intended !== "boolean") throw new HttpError(400, "intended must be true or false", "invalid_body");
    if (board.shot(rc.params.shot).projectId !== project.id) throw new HttpError(404, "No such shot in this project", "shot_not_found");
    let task: Task | null = null;
    // A regression is only recorded once its task exists, so a failed launch leaves the badge up.
    if (!body.intended) {
      const tasks = ctx.services.tasks;
      if (!tasks) throw new HttpError(503, "Tasks are not available, so the regression could not be sent to T3", "tasks_unavailable");
      task = await tasks.launch(project.id, "regression", { shotId: rc.params.shot }, ownerAuthor(rc.viewer));
    }
    return { shot: board.markIntended(rc.params.shot, body.intended), task };
  });

  // ---------------------------------------------------------------- git and flows

  router.get("/api/p/:project/git", async (rc) => {
    const project = rc.project();
    const [state, branch] = await Promise.all([git.state(project.id), git.branchInfo(project.id)]);
    return { state, branch };
  });

  router.get("/api/p/:project/git/log", async (rc) => {
    const project = rc.project();
    const limit = Number(rc.query.get("limit") ?? 50);
    try {
      return await git.log(project.id, { ref: rc.query.get("ref") || undefined, limit: Number.isFinite(limit) ? limit : 50 });
    } catch (err) {
      throw new HttpError(400, (err as Error).message, "git_failed");
    }
  });

  router.get(
    "/api/p/:project/flows",
    (rc) => {
      const flows = board.flows(rc.project().id);
      return isGuest(rc.viewer) ? board.guestFlows(flows) : flows;
    },
    { access: "viewer" },
  );

  router.patch("/api/p/:project/flows/:flow", async (rc) => {
    const body = await rc.body<{ quarantined?: unknown }>();
    if (typeof body?.quarantined !== "boolean") throw new HttpError(400, "quarantined must be true or false", "invalid_body");
    return board.updateFlow(rc.project().id, rc.params.flow, { quarantined: body.quarantined });
  });
}

/** `?page=` (an id or `<kind>:<slug>`) as a page id; guests only reach the pages they may see. */
function pageIdFor(ctx: Ctx, project: Project, param: string, viewer: Viewer): Id {
  const pages = ctx.services.pages;
  if (!pages) throw new HttpError(503, "Pages are not available in this daemon.", "pages_unavailable");
  const page = pages.get(project.id, parsePageRef(param));
  if (isGuest(viewer) && !pages.list(project.id, viewer).some((p) => p.id === page.id)) throw new HttpError(404, "Page not found.", "page_not_found");
  return page.id;
}

function safeShot(board: BoardServiceImpl, id: string | undefined) {
  if (!id) return null;
  try {
    return board.shot(id);
  } catch {
    return null;
  }
}
