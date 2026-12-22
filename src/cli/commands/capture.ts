// `vibeboard capture`: run e2e flows from this checkout and print the screenshots. The fallback
// for agents without MCP: inside a task's worktree it captures as that task.
import type { ProjectSummary, Run, Task } from "../../shared/types.ts";
import { CliError, UsageError, flagBool, flagList, flagString } from "../args.ts";
import type { Command } from "../command.ts";
import { connect, enc, findProject, gitMainRoot, resolveProject, samePath, taskAt } from "../project.ts";
import { exec } from "../which.ts";
import { collectShots, followRuns, printRunResults } from "../runs.ts";

/** The checkout (main or linked worktree) containing path; null outside git. */
async function checkoutOf(path: string): Promise<string | null> {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: path });
  return top.code === 0 ? top.stdout.trim() : null;
}

function parseTimeout(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0) throw new UsageError(`--timeout must be a number of minutes, got "${value}"`);
  return minutes * 60_000;
}

export const capture: Command = {
  name: "capture",
  summary: "Run e2e flows and print the screenshots (CLI fallback for agents)",
  usage: `Usage: vibeboard capture [--project <p>] [--app <id>] [--flow <id>]... [--screen <id>]... [--device <id>]... [--task <id>] [--no-wait] [--json]

Runs the project's e2e flows on a table (simulator, emulator or browser) from the checkout you are
in and waits for them, printing progress and then each screenshot's URL. Inside a task's
worktree (or with --task) the shots become that task's try candidates. Never take
screenshots by hand: this is how screens get onto the board.

Options:
  --project <p>    Project id or slug (default: the project of the current directory)
  --app <id>       Only this app (board section)
  --flow <id>      Only these flows (repeatable or comma-separated; flow id = repo-relative path)
  --screen <id>    Only the flows that reach these screens (repeatable)
  --device <id>    Web apps: only these screen sizes (repeatable or comma-separated; ids of
                   apps.<id>.devices, e.g. mobile; default every device of the app)
  --task <id>      Capture for this task (default: the task whose worktree you are in)
  --no-wait        Queue the runs and exit
  --timeout <min>  Stop waiting after this many minutes (the runs keep going)
  --json           Print the finished runs and their screenshots as JSON

Exit codes: 0 every run passed · 1 a run failed, was cancelled or timed out · 2 bad usage.`,
  flags: { project: "string", app: "string", flow: "list", screen: "list", device: "list", task: "string", "no-wait": "boolean", timeout: "string", json: "boolean" },
  async run(args, io) {
    if (args.positionals.length) throw new UsageError(`Unexpected argument "${args.positionals[0]}" (flows go in --flow)`);
    const timeoutMs = parseTimeout(flagString(args, "timeout"));
    const client = await connect(io);
    const taskRef = flagString(args, "task");
    let task: Task | null = null;
    let project: ProjectSummary;
    if (taskRef) {
      task = await client.get<Task>(`/api/tasks/${enc(taskRef)}`);
      const projects = await client.get<ProjectSummary[]>("/api/projects");
      project = findProject(projects, flagString(args, "project") ?? task.projectId);
      if (project.id !== task.projectId) throw new CliError(`Task ${taskRef} belongs to another project.`);
    } else {
      project = await resolveProject(client, { ref: flagString(args, "project"), path: io.cwd });
      task = await taskAt(client, project, io.cwd);
    }

    // A task captures its worktree; otherwise the checkout we are in, when it is not the main one.
    const here = await checkoutOf(io.cwd);
    const hereMain = here ? await gitMainRoot(here) : null;
    const inLinkedWorktree = !!here && !!hereMain && samePath(hereMain, project.root) && !samePath(here, project.root);
    const checkout = task?.worktreePath ?? (inLinkedWorktree ? here : undefined);

    const body = {
      app: flagString(args, "app"),
      flowIds: flagList(args, "flow").length ? flagList(args, "flow") : undefined,
      screenIds: flagList(args, "screen").length ? flagList(args, "screen") : undefined,
      devices: flagList(args, "device").length ? flagList(args, "device") : undefined,
      taskId: task?.id,
      checkout,
    };
    const runs = await client.post<Run[]>(`/api/p/${enc(project.slug)}/runs`, body);
    if (!runs.length) throw new CliError("Nothing to capture: no flow matches (see `vibeboard capture --help`, or the flows on the board).");
    const label = task ? `task #${task.number}` : project.slug;
    io.err(`Queued ${runs.length} run${runs.length === 1 ? "" : "s"} for ${label}: ${runs.map((r) => `${r.app} (${r.flowIds.length} flow${r.flowIds.length === 1 ? "" : "s"})`).join(", ")}`);
    if (flagBool(args, "no-wait")) {
      for (const run of runs) io.out(run.id);
      return 0;
    }

    const { runs: done, timedOut } = await followRuns(io, client, runs, { quiet: flagBool(args, "json"), timeoutMs });
    const results = await collectShots(client, project.slug, done);
    if (flagBool(args, "json")) io.out(JSON.stringify({ project: project.slug, taskId: task?.id ?? null, timedOut, runs: results }, null, 2));
    else {
      printRunResults(io, client, results);
      const board = `${client.origin}/p/${enc(project.slug)}/board`;
      io.out(timedOut ? `Stopped waiting; the runs go on. Follow them on the board: ${board}` : `Board: ${board}`);
    }
    return !timedOut && done.every((r) => r.status === "passed") ? 0 : 1;
  },
};
