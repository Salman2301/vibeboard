// HTTP routes for Settings → MCP: how to reach the MCP server (stdio command, HTTP endpoint,
// token) and per-client registration, with a button that installs it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "../core/context.ts";
import type { Ctx, Router } from "../core/context.ts";
import { shellQuote } from "../cli/args.ts";
import { installEnv, installMcp, isMcpClient, mcpStatusAll, MCP_CLIENTS } from "./install.ts";
import type { InstallEnv, InstallStatus } from "./install.ts";

export interface McpInfo {
  stdioCommand: string;
  httpUrl: string;
  token: string | null;
  installed: InstallStatus[];
}

/** The bearer token the daemon accepts on /mcp: credentials.json is the source, daemon.json a copy. */
export function readMcpToken(home: string): string | null {
  for (const file of ["credentials.json", "daemon.json"]) {
    const path = join(home, file);
    if (!existsSync(path)) continue;
    try {
      const data = JSON.parse(readFileSync(path, "utf8")) as { mcpToken?: unknown; token?: unknown };
      const token = file === "credentials.json" ? data.mcpToken : data.token;
      if (typeof token === "string" && token) return token;
    } catch {}
  }
  return null;
}

export function stdioCommand(env: InstallEnv): string {
  return [env.command, ...env.args].map(shellQuote).join(" ");
}

export function registerMcpRoutes(ctx: Ctx, router: Router, envFor: () => InstallEnv = () => installEnv()): void {
  router.get("/api/mcp/info", (rc): McpInfo => {
    const env = envFor();
    return {
      stdioCommand: stdioCommand(env),
      httpUrl: `${ctx.origin}/mcp`,
      token: rc.viewer.role === "owner" ? readMcpToken(ctx.home) : null,
      installed: mcpStatusAll(env),
    };
  });

  router.post("/api/mcp/install", async (rc) => {
    const body = await rc.body<{ client?: unknown }>();
    if (!isMcpClient(body?.client)) throw new HttpError(400, `client must be one of ${MCP_CLIENTS.join(", ")}`, "bad_client");
    try {
      const status = await installMcp(body.client, envFor());
      ctx.log.info(`mcp: registered vibeboard with ${status.client} (${status.path})`);
      return { ok: true as const, path: status.path };
    } catch (err) {
      // Config files the user must fix (invalid JSON) or a failing claude CLI: a clear 4xx, not a crash.
      throw new HttpError(422, err instanceof Error ? err.message : String(err), "install_failed");
    }
  });
}
