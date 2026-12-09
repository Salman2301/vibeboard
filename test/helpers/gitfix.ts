// A scratch repo with a bare origin and a second clone that pushes "someone else's" commits, for the pull recovery
// and operation tests. Everything lives in temp dirs.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GitServiceImpl } from "../../src/board/git.ts";
import { workTree } from "../../src/pages/checkout.ts";
import type { Page, Project, Task, WorkCheckout } from "../../src/shared/types.ts";
import { createTempRepo, createTestCtx } from "./ctx.ts";
import { gitIn, identity, isolateGit } from "./git.ts";

export const TWENTY = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";

export function scratch(files: Record<string, string> = { "README.md": "# demo\n", "src/app.ts": TWENTY }) {
  isolateGit();
  const repo = createTempRepo(files);
  identity(repo.root);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vibeboard-origin-")));
  const bare = join(dir, "o.git");
  gitIn(dir, "clone", "-q", "--bare", repo.root, bare);
  gitIn(repo.root, "remote", "add", "origin", bare);
  gitIn(repo.root, "fetch", "-q", "origin");
  gitIn(repo.root, "branch", "-q", "--set-upstream-to=origin/main", "main");
  const elsewhere = join(dir, "elsewhere");
  gitIn(dir, "clone", "-q", bare, elsewhere);
  identity(elsewhere);

  const project = { id: "prj_1", slug: "demo", name: "Demo", root: repo.root, baseBranch: "main", t3ProjectId: null } as Project;
  const launches: { kind: string; args: Record<string, unknown> }[] = [];
  const said: { id: string; text: string }[] = [];
  const tasks = new Map<string, Task>();
  const ctx = createTestCtx({
    projects: { get: () => project },
    git: new GitServiceImpl({ project: () => project, apps: () => null, affectedScreens: () => [] }),
    tasks: {
      get: (id: string) => {
        const t = tasks.get(id);
        if (!t) throw new Error(`unknown task ${id}`);
        return t;
      },
      say: async (id: string, text: string) => {
        said.push({ id, text });
      },
      launch: async (_p: string, kind: string, args: Record<string, unknown>) => {
        launches.push({ kind, args });
        const task = { id: `tsk_${launches.length}`, number: launches.length, state: "working" } as Task;
        tasks.set(task.id, task);
        return task;
      },
    },
  } as never);
  const page = { id: "pg_base", projectId: "prj_1", kind: "explore", slug: "main", title: "main", branch: "main", base: true, basePageId: null, pr: null, issue: null, taskIds: [], checkout: null } as unknown as Page;
  return {
    ctx,
    project,
    root: realpathSync(repo.root),
    launches,
    said,
    tasks,
    wc: (): Promise<WorkCheckout> => workTree(ctx, project, page),
    git: (...args: string[]) => gitIn(repo.root, ...args),
    read: (path: string) => readFileSync(join(repo.root, path), "utf8"),
    write: (path: string, content: string) => {
      mkdirSync(dirname(join(repo.root, path)), { recursive: true });
      writeFileSync(join(repo.root, path), content);
    },
    /** A commit by someone else, pushed to origin and fetched here (not merged). */
    remote: (files: Record<string, string | null>, message = "remote change") => {
      gitIn(elsewhere, "pull", "-q", "--no-rebase", "origin", "main");
      for (const [path, content] of Object.entries(files)) {
        if (content === null) gitIn(elsewhere, "rm", "-q", path);
        else {
          mkdirSync(dirname(join(elsewhere, path)), { recursive: true });
          writeFileSync(join(elsewhere, path), content);
          gitIn(elsewhere, "add", path);
        }
      }
      gitIn(elsewhere, "commit", "-q", "-m", message);
      gitIn(elsewhere, "push", "-q", "origin", "main");
      gitIn(repo.root, "fetch", "-q", "origin");
    },
    cleanup: () => {
      ctx.cleanup();
      repo.cleanup();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** TWENTY with one line replaced. */
export function edit(line: number, text: string): string {
  const lines = TWENTY.split("\n");
  lines[line - 1] = text;
  return lines.join("\n");
}
