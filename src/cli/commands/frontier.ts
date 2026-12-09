// `vibeboard frontier`: what an explore page knows but has not captured yet, and the CLI fallback of the MCP
// tool report_frontier for explore agents without MCP.
import type { FrontierInput, FrontierItem, Page, ProjectSummary } from "../../shared/types.ts";
import { CliError, flagBool, flagString, renderTable, UsageError } from "../args.ts";
import { OK } from "../command.ts";
import type { Command } from "../command.ts";
import type { DaemonClient } from "../daemon.ts";
import { connect, enc, resolveProject } from "../project.ts";
import { readJsonFile, taskAndProject } from "./setup.ts";

/** --page (an id or `explore:<slug>`), else the given page, else the project's base page. */
async function pageParam(client: DaemonClient, project: ProjectSummary, ref: string | null | undefined): Promise<string> {
  if (ref) return ref;
  const base = (await client.get<Page[]>(`/api/p/${enc(project.slug)}/pages`)).find((p) => p.base);
  if (!base) throw new CliError(`${project.name} has no base page yet.`);
  return base.id;
}

export const frontier: Command = {
  name: "frontier",
  summary: "List or add to what explore has not captured yet",
  usage: `Usage: vibeboard frontier [list] [--project <p>] [--page <page>] [--json]
       vibeboard frontier add --task <id> <file.json>

The frontier holds the pages and routes an explore found but did not capture (past its budget),
shown on the board as "Not explored yet". Explore agents report them with the MCP tool
report_frontier; without MCP they write the items as JSON (a list, or {"items": [...]}, each
{route, title, role, app, reason, priority}) and add them with this command.

Options:
  --project <p>  Project id or slug (default: the project of the current directory)
  --page <page>  An explore page: its id or explore:<slug> (default: the task's page, else the base page)
  --task <id>    add: the explore task that found them (its id, or #number)
  --json         list: print the items as JSON`,
  flags: { project: "string", page: "string", task: "string", json: "boolean" },
  async run(args, io) {
    const [verb = "list", ...rest] = args.positionals;
    const client = await connect(io);
    switch (verb) {
      case "list":
      case "ls": {
        if (rest.length) throw new UsageError(`Unexpected argument "${rest[0]}"`);
        const project = await resolveProject(client, { ref: flagString(args, "project"), path: io.cwd });
        const page = await pageParam(client, project, flagString(args, "page"));
        const items = await client.get<FrontierItem[]>(`/api/p/${enc(project.slug)}/pages/${enc(page)}/frontier`);
        if (flagBool(args, "json")) io.out(JSON.stringify(items, null, 2));
        else if (!items.length) io.out("Nothing on the frontier.");
        else io.out(renderTable(["state", "role", "route", "title", "priority"], items.map((i) => [i.state, i.role, i.route, i.title, String(i.priority)])));
        return 0;
      }
      case "add": {
        const taskRef = flagString(args, "task");
        if (!taskRef) throw new UsageError("Give the explore task: vibeboard frontier add --task <id> <file.json>");
        if (rest.length !== 1) throw new UsageError("Give one JSON file: vibeboard frontier add --task <id> <file.json>");
        const data = readJsonFile(io.cwd, rest[0]) as FrontierInput[] | { items?: FrontierInput[] };
        const items = Array.isArray(data) ? data : data?.items;
        if (!Array.isArray(items)) throw new CliError(`${rest[0]} needs a list of items, or {"items": [...]}.`);
        const { task, project } = await taskAndProject(client, io.cwd, taskRef, flagString(args, "project"));
        const page = await pageParam(client, project, flagString(args, "page") ?? task.pageId);
        const saved = await client.post<FrontierItem[]>(`/api/p/${enc(project.slug)}/pages/${enc(page)}/frontier`, { items, taskId: task.id });
        io.out(`${OK} Added ${saved.length} item${saved.length === 1 ? "" : "s"} to the frontier of ${project.name}.`);
        return 0;
      }
      default:
        throw new CliError(`Unknown frontier command "${verb}": use list or add.`);
    }
  },
};
