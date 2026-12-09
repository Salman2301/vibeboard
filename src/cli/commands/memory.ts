// `vibeboard memory`: the project memory every agent vibeboard starts reads (list, add, remove). The CLI
// fallback of the MCP tools project_memory and remember.
import type { MemoryNote, ProjectSummary, Task } from "../../shared/types.ts";
import { CliError, flagBool, flagString, UsageError } from "../args.ts";
import type { Command } from "../command.ts";
import { connect, enc, findProject, resolveProject, taskAt } from "../project.ts";

export const memory: Command = {
  name: "memory",
  summary: "Show or add to the project memory agents read",
  usage: `Usage: vibeboard memory [list] [--project <p>] [--json]
       vibeboard memory add "<note>" [--project <p>] [--task <id>]
       vibeboard memory rm <note-id> [--project <p>]

The project memory holds what was learned about a project (a setup step, an app quirk, a
selector that works, an assumption that turned out wrong). vibeboard gives it to every agent it
starts on the project; agents add to it with the MCP tool remember, or with this command.
One or two sentences per note, never credentials. Kept on this machine, not in the repo.

Options:
  --project <p>  Project id or slug (default: the project of the current directory)
  --task <id>    add: save it as that task's agent (default: the task whose worktree you are in)
  --json         list: print the notes as JSON`,
  flags: { project: "string", task: "string", json: "boolean" },
  async run(args, io) {
    const [verb = "list", ...rest] = args.positionals;
    const client = await connect(io);
    const taskRef = flagString(args, "task");
    let project: ProjectSummary;
    let task: Task | null = null;
    if (taskRef) {
      task = await client.get<Task>(`/api/tasks/${enc(taskRef)}`);
      project = findProject(await client.get<ProjectSummary[]>("/api/projects"), flagString(args, "project") ?? task.projectId);
    } else {
      project = await resolveProject(client, { ref: flagString(args, "project"), path: io.cwd });
    }
    const base = `/api/p/${enc(project.slug)}/memory`;
    switch (verb) {
      case "list":
      case "ls": {
        if (rest.length) throw new UsageError(`Unexpected argument "${rest[0]}"`);
        const notes = await client.get<MemoryNote[]>(base);
        if (flagBool(args, "json")) io.out(JSON.stringify(notes, null, 2));
        else if (!notes.length) io.out(`${project.name} has no memory notes yet. Add one: vibeboard memory add "<note>"`);
        else for (const n of notes) io.out(`${n.id}  ${n.text}  (${n.source === "owner" ? "owner" : n.by})`);
        return 0;
      }
      case "add": {
        const text = rest.join(" ").trim();
        if (!text) throw new UsageError('Give the note: vibeboard memory add "<note>"');
        task ??= await taskAt(client, project, io.cwd);
        const saved = await client.post<{ note: MemoryNote; duplicate: boolean }>(base, { text, ...(task ? { taskId: task.id } : {}) });
        io.out(saved.duplicate ? `Already remembered (${saved.note.id}).` : `Remembered for ${project.name} (${saved.note.id}).`);
        return 0;
      }
      case "rm":
      case "remove": {
        if (rest.length !== 1) throw new UsageError("Give one note id: vibeboard memory rm <note-id> (see vibeboard memory list)");
        await client.request("DELETE", `${base}/${enc(rest[0])}`);
        io.out(`Removed ${rest[0]}.`);
        return 0;
      }
      default:
        throw new CliError(`Unknown memory command "${verb}": use list, add or rm.`);
    }
  },
};
