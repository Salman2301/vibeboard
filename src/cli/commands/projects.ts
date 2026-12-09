// `vibeboard projects`: every project with a one-line summary.
import type { ProjectSummary } from "../../shared/types.ts";
import { flagBool, renderTable, UsageError } from "../args.ts";
import type { Command } from "../command.ts";
import { connect, enc } from "../project.ts";

const count = (n: number, word: string): string => (n ? `${n} ${word}` : "");

export const projects: Command = {
  name: "projects",
  summary: "List projects with a summary",
  usage: `Usage: vibeboard projects [--json]

Lists every vibeboard project: branch, screens, open comments, tasks, failing flows, active runs.

Options:
  --json   Print the summaries as JSON`,
  flags: { json: "boolean" },
  async run(args, io) {
    if (args.positionals.length) throw new UsageError(`Unexpected argument "${args.positionals[0]}"`);
    const client = await connect(io);
    const list = await client.get<ProjectSummary[]>("/api/projects");
    if (flagBool(args, "json")) {
      io.out(JSON.stringify(list, null, 2));
      return 0;
    }
    if (!list.length) {
      io.out("No projects yet: run `vibeboard init` in a repo.");
      return 0;
    }
    const rows = list.map((p) => {
      const attention = [
        count(p.openComments, "open comments"),
        count(p.pendingApproval, "awaiting approval"),
        count(p.tasksWorking, "tasks working"),
        count(p.tasksReview, "to review"),
        count(p.failingFlows, "failing flows"),
        count(p.unexpectedChanges, "unexpected changes"),
        count(p.runsActive, "runs active"),
        p.configError ? "config error" : "",
      ].filter(Boolean);
      const branch = p.branch ? `${p.branch}${p.dirty ? "*" : ""}` : "-";
      return [p.slug, p.name, branch, String(p.screens), attention.join(", ") || "-", p.root];
    });
    io.out(renderTable(["SLUG", "NAME", "BRANCH", "SCREENS", "STATUS", "ROOT"], rows));
    io.out(`\nBoards: ${client.origin}/p/<slug>/board  (e.g. ${client.origin}/p/${enc(list[0].slug)}/board)`);
    return 0;
  },
};
