// `vibeboard serve`: run the daemon in this process and open the app.
import { spawn } from "node:child_process";
import { CliError, UsageError, flagBool, flagString } from "../args.ts";
import type { Io } from "../args.ts";
import type { Command } from "../command.ts";

const DEFAULT_VITE_URL = "http://localhost:5173";

export function openBrowser(url: string): void {
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  try {
    const child = spawn(opener, [url], { detached: true, windowsHide: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

export function parsePort(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`--port must be a port number, got "${value}"`);
  return port;
}

export const serve: Command = {
  name: "serve",
  summary: "Run the vibeboard daemon and open the app",
  usage: `Usage: vibeboard serve [--port <n>] [--host <addr>] [--no-open] [--dev]

Runs the vibeboard daemon (one per machine) in this terminal: the HTTP API, the MCP server
at /mcp, the run queue and the web app. Stops with Ctrl-C.

Options:
  --port <n>     Port to listen on (default $VIBEBOARD_PORT or 4747)
  --host <addr>  Address to bind (default 127.0.0.1; sharing goes through a tunnel, not this)
  --no-open      Do not open the app in the browser
  --dev          Serve the web app from Vite ($VIBEBOARD_VITE_URL, default ${DEFAULT_VITE_URL})

Environment:
  VIBEBOARD_HOME     Data directory (default ~/.vibeboard)`,
  flags: { port: "string", host: "string", "no-open": "boolean", dev: "boolean" },
  async run(args, io: Io) {
    const port = parsePort(flagString(args, "port"));
    const dev = flagBool(args, "dev");
    const open = !flagBool(args, "no-open");
    const { startDaemon, DaemonStartError } = await import("../../daemon/main.ts");
    let origin: string;
    try {
      const daemon = await startDaemon({ home: io.home, port, dev, host: flagString(args, "host") });
      origin = daemon.origin;
    } catch (err) {
      if (err instanceof DaemonStartError && err.code === "ALREADY_RUNNING") {
        io.out(err.message);
        if (open && err.origin) openBrowser(err.origin);
        return 0;
      }
      if (err instanceof DaemonStartError) throw new CliError(err.message);
      throw err;
    }
    const appUrl = dev ? (process.env.VIBEBOARD_VITE_URL ?? DEFAULT_VITE_URL) : origin;
    io.out(`vibeboard is running at ${origin}${dev ? ` (web app: ${appUrl})` : ""}. Ctrl-C stops it.`);
    if (open) openBrowser(appUrl);
    return null;
  },
};
