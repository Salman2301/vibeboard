// The `vibeboard` command line. Exit codes: 0 ok · 1 failure · 2 bad usage.
import { CliError, parseArgs, processIo, UsageError } from "./args.ts";
import type { Io } from "./args.ts";
import type { Command } from "./command.ts";
import { capture } from "./commands/capture.ts";
import { doctor } from "./commands/doctor.ts";
import { frontier } from "./commands/frontier.ts";
import { git } from "./commands/git.ts";
import { importCommand } from "./commands/import.ts";
import { init } from "./commands/init.ts";
import { mcp } from "./commands/mcp.ts";
import { memory } from "./commands/memory.ts";
import { projects } from "./commands/projects.ts";
import { serve } from "./commands/serve.ts";
import { setup } from "./commands/setup.ts";
import { share } from "./commands/share.ts";
import { worktreeSetup } from "./commands/worktree-setup.ts";
import { DaemonError } from "./daemon.ts";
import { defaultHome, VERSION } from "./paths.ts";

const COMMANDS: Command[] = [serve, init, projects, setup, capture, memory, frontier, git, mcp, share, doctor, importCommand, worktreeSetup];

function globalHelp(): string {
  const width = Math.max(...COMMANDS.map((c) => c.name.length));
  return `vibeboard ${VERSION}: a board of your app's screens, captured by e2e flows, tied to git.

Usage: vibeboard <command> [options]

Commands:
${COMMANDS.map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`).join("\n")}

Run \`vibeboard <command> --help\` for a command's options.
Data lives in $VIBEBOARD_HOME (default ~/.vibeboard).`;
}

export async function main(argv: string[], io: Io): Promise<number | null> {
  const [name, ...rest] = argv;
  if (name === undefined || name === "-h" || name === "--help" || name === "help") {
    const topic = name === "help" ? COMMANDS.find((c) => c.name === rest[0]) : undefined;
    io.out(topic ? topic.usage : globalHelp());
    return 0;
  }
  if (name === "-v" || name === "--version" || name === "version") {
    io.out(VERSION);
    return 0;
  }
  const command = COMMANDS.find((c) => c.name === name);
  if (!command) {
    io.err(`vibeboard: unknown command "${name}".\n`);
    io.err(globalHelp());
    return 2;
  }
  try {
    const args = parseArgs(rest, command.flags);
    if (args.help) {
      io.out(command.usage);
      return 0;
    }
    return await command.run(args, io);
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`vibeboard ${name}: ${err.message}\n`);
      io.err(command.usage);
      return 2;
    }
    if (err instanceof CliError || err instanceof DaemonError) {
      io.err(`vibeboard ${name}: ${err.message}`);
      return 1;
    }
    io.err(`vibeboard ${name} failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    return 1;
  }
}

/** Exit once stdout has drained (pipes are asynchronous on macOS; exiting early truncates output). */
function exitAfterFlush(code: number): void {
  process.stdout.write("", () => process.exit(code));
}

const isEntry = process.argv[1] !== undefined && /(?:^|[/\\])(?:vibeboard(?:\.mjs)?|main\.ts)$/.test(process.argv[1]);
if (isEntry) {
  main(process.argv.slice(2), processIo(defaultHome())).then(
    (code) => {
      if (code !== null) exitAfterFlush(code);
    },
    (err: unknown) => {
      process.stderr.write(`vibeboard: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      exitAfterFlush(1);
    },
  );
}
