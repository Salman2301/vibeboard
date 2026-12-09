// `vibeboard worktree-setup`: make a fresh worktree runnable (env files copied, dependencies
// installed). Meant for T3's worktree setup hook, which sets T3CODE_PROJECT_ROOT and
// T3CODE_WORKTREE_PATH; vibeboard also runs it itself before a worktree's first capture.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ProjectSummary } from "../../shared/types.ts";
import { CliError, UsageError, flagString } from "../args.ts";
import { OK, WARN } from "../command.ts";
import type { Command } from "../command.ts";
import { isMissingRoute } from "../daemon.ts";
import { connect, enc, findProject, gitMainRoot, NOT_A_PROJECT, samePath } from "../project.ts";
import { exec } from "../which.ts";

interface SetupResult {
  copied?: string[];
  installed?: boolean;
  skipped?: boolean;
}

export const worktreeSetup: Command = {
  name: "worktree-setup",
  summary: "Prepare a worktree for captures (env files, dependencies)",
  usage: `Usage: vibeboard worktree-setup [--checkout <path>] [--project <p>]

Copies the project's gitignored files (worktree.copyFiles: .env…) from the main checkout
and runs worktree.install when dependencies are missing or the lockfile changed.

The checkout is --checkout, else $T3CODE_WORKTREE_PATH, else the current directory's
checkout; the project is --project, else the repo at $T3CODE_PROJECT_ROOT, else the
checkout's main repo.`,
  flags: { checkout: "string", project: "string" },
  async run(args, io) {
    if (args.positionals.length) throw new UsageError(`Unexpected argument "${args.positionals[0]}"`);
    const start = resolve(io.cwd, flagString(args, "checkout") ?? process.env.T3CODE_WORKTREE_PATH ?? ".");
    if (!existsSync(start)) throw new CliError(`${start} does not exist.`);
    const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: start });
    if (top.code !== 0) throw new CliError(`${start} is not inside a git checkout.`);
    const checkout = top.stdout.trim();

    const client = await connect(io);
    const projects = await client.get<ProjectSummary[]>("/api/projects");
    const ref = flagString(args, "project");
    let project: ProjectSummary | undefined;
    if (ref) project = findProject(projects, ref);
    else {
      const root = process.env.T3CODE_PROJECT_ROOT ?? (await gitMainRoot(checkout));
      project = root ? projects.find((p) => samePath(p.root, root)) : undefined;
    }
    if (!project) throw new CliError(NOT_A_PROJECT);
    if (samePath(checkout, project.root)) {
      io.out(`${OK} ${checkout} is the main checkout; nothing to set up.`);
      return 0;
    }

    io.err(`Setting up ${checkout} for ${project.slug}…`);
    let result: SetupResult;
    try {
      result = await client.post<SetupResult>(`/api/p/${enc(project.slug)}/worktree-setup`, { checkout }, { timeoutMs: 20 * 60_000 });
    } catch (err) {
      if (isMissingRoute(err)) {
        // A setup hook must not block the worktree: vibeboard prepares it before its first capture anyway.
        io.out(`${WARN} This vibeboard daemon cannot set up worktrees on request; it will do so before the first capture.`);
        return 0;
      }
      throw err;
    }
    if (result.skipped) io.out(`${OK} Already set up.`);
    else {
      const copied = result.copied?.length ? `copied ${result.copied.join(", ")}` : "nothing to copy";
      io.out(`${OK} Ready: ${copied}${result.installed ? "; dependencies installed" : ""}.`);
    }
    return 0;
  },
};
