// `vibeboard import flow-board <dir>`: bring a flow board (screens, comments,
// versions) into a project.
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { CliError, UsageError, flagString } from "../args.ts";
import { OK } from "../command.ts";
import type { Command } from "../command.ts";
import { isMissingRoute } from "../daemon.ts";
import { connect, enc, resolveProject } from "../project.ts";

export const importCommand: Command = {
  name: "import",
  summary: "Import a flow board directory into a project",
  usage: `Usage: vibeboard import flow-board <dir> [--project <p>]

Imports an existing flow board (its screens, version history and comments) into the
project, so nothing from the old board is lost.

Options:
  --project <p>   Project id or slug (default: the project of the current directory)`,
  flags: { project: "string" },
  async run(args, io) {
    const [kind, dir, extra] = args.positionals;
    if (kind !== "flow-board") throw new UsageError(kind ? `Unknown import kind "${kind}": only flow-board` : "Say what to import: vibeboard import flow-board <dir>");
    if (!dir) throw new UsageError("Missing the flow board directory");
    if (extra) throw new UsageError(`Unexpected argument "${extra}"`);
    const path = resolve(io.cwd, dir);
    if (!existsSync(path) || !statSync(path).isDirectory()) throw new CliError(`${path} is not a directory.`);
    const client = await connect(io);
    const project = await resolveProject(client, { ref: flagString(args, "project"), path: io.cwd });
    io.err(`Importing ${path} into ${project.slug}…`);
    let result: { screens: number; comments: number; versions: number };
    try {
      result = await client.post(`/api/p/${enc(project.slug)}/import/flow-board`, { dir: path }, { timeoutMs: 15 * 60_000 });
    } catch (err) {
      if (isMissingRoute(err)) throw new CliError("This vibeboard daemon cannot import flow boards yet.");
      throw err;
    }
    io.out(`${OK} Imported ${result.screens} screens, ${result.versions} versions and ${result.comments} comments.`);
    io.out(`Board: ${client.origin}/p/${enc(project.slug)}/board`);
    return 0;
  },
};
