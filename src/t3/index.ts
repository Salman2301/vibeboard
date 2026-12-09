// The t3 module: T3Service on ctx.services.t3 (the session with the local T3 Code server), its owner-only
// HTTP routes and the t3_status MCP tool.
import { HttpError, type Module, type Router, type McpRegistry } from "../core/context.ts";
import type { T3Status } from "../shared/types.ts";
import { T3ServiceImpl } from "./service.ts";

let service: T3ServiceImpl | null = null;

export const module: Module = {
  name: "t3",
  init(ctx, router, mcp) {
    const t3 = new T3ServiceImpl(ctx);
    service = t3;
    ctx.services.t3 = t3;
    registerRoutes(router, t3, (project) => ctx.services.projects.get(project).id);
    registerMcp(mcp, t3);
  },
  start() {
    // Connects in the background; T3 being down only shows in the status.
    service?.start();
  },
  stop() {
    service?.stop();
    service = null;
  },
};

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${key} must be a string`, "invalid");
  return value;
}

function registerRoutes(router: Router, t3: T3ServiceImpl, projectId: (idOrSlug: string) => string): void {
  router.get("/api/t3/status", () => t3.status());
  router.get("/api/t3/catalog", () => t3.catalog());
  router.get("/api/t3/editors", () => ({ editors: t3.editors() }));
  router.post("/api/t3/connect", async (rc) => {
    const body = await rc.body<Record<string, unknown>>();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "Expected a JSON object", "invalid");
    return t3.connect({
      pairingToken: optionalString(body, "pairingToken"),
      token: optionalString(body, "token"),
      baseUrl: optionalString(body, "baseUrl"),
    });
  });
  router.get("/api/t3/threads", (rc) => {
    const project = rc.query.get("project");
    return t3.threads(project ? projectId(project) : undefined);
  });
}

function statusText(status: T3Status): string {
  if (status.connected) {
    const expires = status.tokenExpiresAt ? `; session expires ${status.tokenExpiresAt.slice(0, 10)}` : "";
    return `Connected to T3 ${status.serverVersion ?? ""} on ${status.environmentLabel ?? status.baseUrl}${expires}.`;
  }
  if (!status.paired && status.environmentLabel) return `T3 ${status.serverVersion ?? ""} is running on ${status.environmentLabel} (${status.baseUrl}), but vibeboard is not paired with it yet: ${status.error ?? ""}`;
  return `Not connected to T3 (${status.baseUrl}): ${status.error ?? "unknown reason"}`;
}

function registerMcp(mcp: McpRegistry, t3: T3ServiceImpl): void {
  mcp.tool({
    name: "t3_status",
    title: "T3 connection status",
    description: "Whether vibeboard is connected to T3 Code, which environment and version, when its session expires, and why not when it is not.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: {
      type: "object",
      properties: {
        connected: { type: "boolean" },
        paired: { type: "boolean" },
        baseUrl: { type: "string" },
        environmentId: { type: ["string", "null"] },
        environmentLabel: { type: ["string", "null"] },
        serverVersion: { type: ["string", "null"] },
        tokenExpiresAt: { type: ["string", "null"] },
        error: { type: ["string", "null"] },
      },
      required: ["connected", "paired", "baseUrl", "environmentId", "environmentLabel", "serverVersion", "tokenExpiresAt", "error"],
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    async handler() {
      const status = t3.status();
      return { content: [{ type: "text", text: statusText(status) }], structuredContent: { ...status } };
    },
  });
}

export { T3ServiceImpl } from "./service.ts";
export { issueLocalSession, VIBEBOARD_SCOPES } from "./credentials.ts";
export { isT3Error, T3Error } from "./errors.ts";
