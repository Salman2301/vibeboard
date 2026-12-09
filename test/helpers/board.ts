// A real board (projects, git, board services) over a temp repo, with a stub pages service that
// knows the pages a test adds. For tests of ingest, lenses, scope and page worktrees.
import { HttpError, type PagesService } from "../../src/core/context.ts";
import { BoardServiceImpl, StateCache } from "../../src/board/board.ts";
import { GitServiceImpl } from "../../src/board/git.ts";
import { ImageStore } from "../../src/board/images.ts";
import { MapStore } from "../../src/board/maps.ts";
import { ProjectsServiceImpl } from "../../src/board/projects.ts";
import type { VibeBoardConfig } from "../../src/shared/config.ts";
import type { Id, Page, PageInput, Project } from "../../src/shared/types.ts";
import { createTempRepo, createTestCtx, type TestCtx } from "./ctx.ts";

export const BOARD_CONFIG = {
  version: 1,
  name: "Demo",
  baseBranch: "main",
  apps: { web: { title: "Web", platform: "web", runner: "playwright", flowsDir: "e2e", inputs: ["src/**"] } },
} as unknown as VibeBoardConfig;

export interface BoardFixture {
  ctx: TestCtx;
  repo: ReturnType<typeof createTempRepo>;
  project: Project;
  git: GitServiceImpl;
  board: BoardServiceImpl;
  maps: MapStore;
  pages: Map<Id, Page>;
  /** What the board passed to pages.noteLinks. */
  notedLinks: Parameters<PagesService["noteLinks"]>[1][];
  addPage(input: Partial<Page> & Pick<PageInput, "kind">): Page;
  cleanup(): void;
}

/** `config` replaces BOARD_CONFIG (committed as vibeboard.config.json), e.g. other app inputs. */
export async function createBoardFixture(files: Record<string, string> = {}, config: VibeBoardConfig = BOARD_CONFIG): Promise<BoardFixture> {
  const repo = createTempRepo({ "vibeboard.config.json": `${JSON.stringify(config, null, 2)}\n`, "src/app.ts": "export const v = 1;\n", ...files });
  const ctx = createTestCtx();
  let board: BoardServiceImpl | null = null;
  let projects: ProjectsServiceImpl | null = null;
  const git = new GitServiceImpl({
    project: (id) => (projects as ProjectsServiceImpl).get(id),
    apps: (id) => projects?.lastGoodConfig(id)?.apps ?? null,
    affectedScreens: (id, changed) => board?.affectedScreens(id, changed) ?? [],
    warn: () => {},
  });
  const states = new StateCache(git);
  projects = new ProjectsServiceImpl(ctx, git, { activated() {}, archived() {}, configChanged() {}, stateOf: (id) => states.get(id) });
  const maps = new MapStore(ctx.home);
  board = new BoardServiceImpl({ ctx, projects, git, images: new ImageStore(ctx.home), maps, states, changed() {} });
  ctx.services.projects = projects;
  ctx.services.git = git;
  ctx.services.board = board;
  const project = await projects.add({ root: repo.root, config });

  const pages = new Map<Id, Page>();
  const notedLinks: BoardFixture["notedLinks"] = [];
  const find = (ref: Parameters<PagesService["get"]>[1]): Page => {
    const page = typeof ref === "string" ? pages.get(ref) : [...pages.values()].find((p) => p.kind === ref.kind && p.slug === ref.slug);
    if (!page) throw new HttpError(404, "Page not found.", "page_not_found");
    return page;
  };
  ctx.services.pages = {
    get: (_projectId, ref) => find(ref),
    list: () => [...pages.values()],
    update: (_projectId, pageId, patch) => Object.assign(find(pageId), patch),
    noteLinks: (_projectId, input) => void notedLinks.push(input),
  } as Partial<PagesService> as PagesService;

  let n = 0;
  const addPage: BoardFixture["addPage"] = (input) => {
    n += 1;
    const at = new Date().toISOString();
    const page: Page = {
      id: `pg_${n}`,
      projectId: project.id,
      slug: input.slug ?? `page-${n}`,
      title: input.title ?? `Page ${n}`,
      branch: null,
      base: false,
      production: false,
      url: null,
      budget: 20,
      basePageId: null,
      issue: null,
      pr: null,
      taskIds: [],
      scope: { screens: [], flows: [], reason: null, by: null },
      hiddenApps: [],
      status: "active",
      checkout: null,
      worktree: false,
      stats: { screens: 0, captured: 0, frontier: 0, openComments: 0 },
      order: n,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      settledAt: null,
      ...input,
    };
    pages.set(page.id, page);
    return page;
  };

  return {
    ctx,
    repo,
    project,
    git,
    board,
    maps,
    pages,
    notedLinks,
    addPage,
    cleanup() {
      ctx.cleanup();
      repo.cleanup();
    },
  };
}
