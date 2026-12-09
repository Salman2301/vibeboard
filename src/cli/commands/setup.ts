// `vibeboard setup`: the project's setup (roles, environments, explore budget), and the CLI fallback of the
// MCP tool submit_setup for init agents without MCP.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ProjectSetup, ProjectSummary, Task } from "../../shared/types.ts";
import { CliError, flagBool, flagString, UsageError } from "../args.ts";
import { OK } from "../command.ts";
import type { Command } from "../command.ts";
import type { DaemonClient } from "../daemon.ts";
import { connect, enc, findProject, resolveProject } from "../project.ts";

/** A JSON file the agent wrote ("-" reads stdin). */
export function readJsonFile(cwd: string, file: string): unknown {
  const path = file === "-" ? 0 : resolve(cwd, file);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new CliError(`Cannot read ${file}: ${(err as Error).message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new CliError(`${file} is not valid JSON: ${(err as Error).message}`);
  }
}

/** --task's task (its id, or #number in the project of --project or the current directory) and its project. */
export async function taskAndProject(client: DaemonClient, cwd: string, taskRef: string, projectRef: string | undefined): Promise<{ task: Task; project: ProjectSummary }> {
  if (/^#?\d+$/.test(taskRef)) {
    const project = await resolveProject(client, { ref: projectRef, path: cwd });
    const number = Number(taskRef.replace("#", ""));
    const task = (await client.get<Task[]>(`/api/p/${enc(project.slug)}/tasks`)).find((t) => t.number === number);
    if (!task) throw new CliError(`No task #${number} in ${project.name}.`);
    return { task, project };
  }
  const task = await client.get<Task>(`/api/tasks/${enc(taskRef)}`);
  const project = findProject(await client.get<ProjectSummary[]>("/api/projects"), projectRef ?? task.projectId);
  return { task, project };
}

export const setup: Command = {
  name: "setup",
  summary: "Show the project setup, or submit an init task's proposal",
  usage: `Usage: vibeboard setup [show] [--project <p>] [--json]
       vibeboard setup submit --task <id> <file.json>

The project setup holds the app's roles, environments (branches) and explore budget. A project
setup task (Initialize with T3) proposes them with the MCP tool submit_setup; without MCP it
writes the same JSON object (summary, roles, environments, routes, notes, productionData) to a
file and submits it with \`vibeboard setup submit\`. The owner reviews it on the setup page.

Options:
  --project <p>  Project id or slug (default: the project of the current directory)
  --task <id>    submit: the project setup task (its id, or #number)
  --json         show: print the setup as JSON`,
  flags: { project: "string", task: "string", json: "boolean" },
  async run(args, io) {
    const [verb = "show", ...rest] = args.positionals;
    const client = await connect(io);
    switch (verb) {
      case "show": {
        if (rest.length) throw new UsageError(`Unexpected argument "${rest[0]}"`);
        const project = await resolveProject(client, { ref: flagString(args, "project"), path: io.cwd });
        const current = await client.get<ProjectSetup>(`/api/p/${enc(project.slug)}/setup`);
        if (flagBool(args, "json")) {
          io.out(JSON.stringify(current, null, 2));
          return 0;
        }
        io.out(`${project.name}: setup ${current.state}${current.productionData ? " · production data" : ""} · explore budget ${current.budget} new screens`);
        io.out(`Roles: ${current.roles.map((r) => `${r.title} (${r.id})`).join(", ")}`);
        io.out(`Environments: ${current.environments.map((e) => `${e.title} (${e.branch}${e.production ? ", production" : ""})`).join(", ")}`);
        if (current.state !== "ready") io.out(`Finish it on ${client.origin}/p/${enc(project.slug)}/setup`);
        return 0;
      }
      case "submit": {
        const taskRef = flagString(args, "task");
        if (!taskRef) throw new UsageError("Give the project setup task: vibeboard setup submit --task <id> <file.json>");
        if (rest.length !== 1) throw new UsageError("Give one JSON file: vibeboard setup submit --task <id> <file.json>");
        const proposal = readJsonFile(io.cwd, rest[0]);
        const { task, project } = await taskAndProject(client, io.cwd, taskRef, flagString(args, "project"));
        const saved = await client.post<ProjectSetup>(`/api/p/${enc(project.slug)}/setup/proposal`, { taskId: task.id, proposal });
        const p = saved.proposal;
        io.out(`${OK} Submitted${p ? `: ${p.roles.length} roles, ${p.environments.length} environments, ${p.routes.length} routes, ${p.notes.length} notes` : ""}. The owner reviews it on the setup page.`);
        return 0;
      }
      default:
        throw new CliError(`Unknown setup command "${verb}": use show or submit.`);
    }
  },
};
