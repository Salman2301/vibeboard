// Which project (and task) a CLI command is about: --project, else the repo of the given
// path (a task worktree resolves to its main repo), plus the connection to the daemon.
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ProjectSummary, Task } from "../shared/types.ts";
import { CliError } from "./args.ts";
import type { Io } from "./args.ts";
import { DaemonClient, ensureDaemon } from "./daemon.ts";
import { exec } from "./which.ts";

export const NOT_A_PROJECT = "This directory is not a vibeboard project: run `vibeboard init` here, or pass --project";

export const enc = encodeURIComponent;

/** The daemon, started when needed (unless spawn is false). */
export async function connect(io: Io, opts: { spawn?: boolean } = {}): Promise<DaemonClient> {
  const spawn = opts.spawn ?? true;
  const endpoint = await ensureDaemon(io.home, { spawn, onStart: () => io.err("Starting the vibeboard daemon…") });
  if (endpoint) return new DaemonClient(endpoint);
  throw new CliError(
    spawn ? `The vibeboard daemon did not start within 20 s; see ${join(io.home, "logs", "daemon.log")}.` : "The vibeboard daemon is not running: start it with `vibeboard serve`.",
  );
}

export function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export const samePath = (a: string, b: string): boolean => realPath(a) === realPath(b);

export function isInside(child: string, parent: string): boolean {
  const rel = relative(realPath(parent), realPath(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The main checkout of the repo containing `path` (linked worktrees resolve to it); null outside git. */
export async function gitMainRoot(path: string): Promise<string | null> {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: path });
  if (top.code !== 0) return null;
  const toplevel = top.stdout.trim();
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: path });
  if (common.code !== 0) return toplevel;
  const commonDir = common.stdout.trim();
  return basename(commonDir) === ".git" ? dirname(commonDir) : toplevel;
}

export function findProject(projects: ProjectSummary[], ref: string): ProjectSummary {
  const hit = projects.find((p) => p.id === ref || p.slug === ref) ?? projects.find((p) => p.name.toLowerCase() === ref.toLowerCase());
  if (hit) return hit;
  throw new CliError(`No vibeboard project "${ref}". Projects: ${projects.map((p) => p.slug).join(", ") || "none yet (run `vibeboard init`)"}.`);
}

/** --project (id, slug or name), else the project whose repo contains `path`. */
export async function resolveProject(client: DaemonClient, opts: { ref?: string; path: string }): Promise<ProjectSummary> {
  const projects = await client.get<ProjectSummary[]>("/api/projects");
  if (opts.ref) return findProject(projects, opts.ref);
  const root = await gitMainRoot(opts.path);
  const hit = (root ? projects.find((p) => samePath(p.root, root)) : undefined) ?? projects.find((p) => isInside(opts.path, p.root));
  if (!hit) throw new CliError(NOT_A_PROJECT);
  return hit;
}

/** The project's task whose worktree contains `path`, if any. */
export async function taskAt(client: DaemonClient, project: ProjectSummary, path: string): Promise<Task | null> {
  const tasks = await client.get<Task[]>(`/api/p/${enc(project.slug)}/tasks`).catch(() => [] as Task[]);
  return tasks.find((t) => t.worktreePath && isInside(path, t.worktreePath)) ?? null;
}
