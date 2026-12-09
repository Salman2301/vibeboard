// `vibeboard mcp`: the stdio MCP server (a pipe to the daemon), plus `mcp install` and `mcp status`.
import { renderTable, UsageError } from "../args.ts";
import type { Io } from "../args.ts";
import { FAIL, OK, SKIP } from "../command.ts";
import type { Command } from "../command.ts";
import { clientDetected, installEnv, installMcp, isMcpClient, mcpStatus, MCP_CLIENTS } from "../../mcp/install.ts";
import type { InstallEnv, McpClient } from "../../mcp/install.ts";

const CLIENT_NAMES: Record<McpClient, string> = { "claude-code": "Claude Code", codex: "Codex", "claude-desktop": "Claude Desktop" };

export const clientName = (client: McpClient): string => CLIENT_NAMES[client];

/** Install for each client; prints one line per client. Resolves the clients that failed. */
export async function installClients(io: Io, clients: McpClient[], env: InstallEnv = installEnv()): Promise<McpClient[]> {
  const failed: McpClient[] = [];
  for (const client of clients) {
    try {
      const status = await installMcp(client, env);
      const extra = client === "claude-code" ? " (and allowed mcp__vibeboard__* in Claude Code's settings.json)" : "";
      io.out(`${OK} ${clientName(client)}: ${status.path}${extra}`);
    } catch (err) {
      failed.push(client);
      io.out(`${FAIL} ${clientName(client)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return failed;
}

async function install(io: Io, target: string): Promise<number> {
  const env = installEnv();
  let clients: McpClient[];
  if (target === "all") {
    clients = MCP_CLIENTS.filter((c) => clientDetected(c, env));
    if (!clients.length) {
      io.err("No MCP client found on this machine (Claude Code, Codex, Claude Desktop). Name one to register anyway: vibeboard mcp install claude-code");
      return 1;
    }
  } else if (isMcpClient(target)) {
    clients = [target];
  } else {
    throw new UsageError(`Unknown MCP client "${target}": use ${MCP_CLIENTS.join(", ")} or all`);
  }
  const failed = await installClients(io, clients, env);
  if (!failed.length) io.out(`Restart the client (or start a new session) to load the vibeboard tools.`);
  return failed.length ? 1 : 0;
}

function status(io: Io): number {
  const env = installEnv();
  const rows = MCP_CLIENTS.map((client) => {
    const s = mcpStatus(client, env);
    const mark = s.present ? OK : clientDetected(client, env) ? FAIL : SKIP;
    const note = s.present ? "registered" : clientDetected(client, env) ? `not registered: vibeboard mcp install ${client}` : "client not found";
    return [mark, clientName(client), note, s.path];
  });
  io.out(renderTable(["", "CLIENT", "STATUS", "CONFIG"], rows));
  io.out(`\nstdio command: ${[env.command, ...env.args].join(" ")}`);
  return 0;
}

export const mcp: Command = {
  name: "mcp",
  summary: "Stdio MCP server for agents; `mcp install` registers it",
  usage: `Usage:
  vibeboard mcp                         Stdio MCP server (what agent clients spawn)
  vibeboard mcp install [client|all]    Register vibeboard with claude-code, codex, claude-desktop (default: all found)
  vibeboard mcp status                  Show where vibeboard is registered

The stdio server is a thin pipe to the daemon's MCP endpoint (it starts the daemon when
needed) and works out the project and task from the directory it is started in. It is
registered at user scope with absolute paths, so every T3 worktree gets it. For Claude
Code, mcp__vibeboard__* is also added to permissions.allow so approval modes do not stall.`,
  flags: {},
  async run(args, io) {
    const [sub, target, ...extra] = args.positionals;
    if (sub === undefined) {
      const { runStdioPipe } = await import("../../mcp/stdio.ts");
      await runStdioPipe();
      return 0;
    }
    if (sub === "install") {
      if (extra.length) throw new UsageError(`Unexpected argument "${extra[0]}"`);
      return install(io, target ?? "all");
    }
    if (sub === "status") return status(io);
    throw new UsageError(`Unknown subcommand "mcp ${sub}"`);
  },
};
