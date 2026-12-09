// MCP surface of project setup: submit_setup, the init task's way to hand its findings to the owner.
import type { McpRegistry, McpToolResult } from "../core/context.ts";
import type { SetupProposalInput } from "../shared/types.ts";
import type { SetupServiceImpl } from "./service.ts";

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const NULLABLE_STRING = { type: ["string", "null"] };

const ROLE = {
  type: "object",
  properties: {
    id: { type: "string", description: 'Role id: lower-case letters, digits and "-" ("admin", "member"); "public" is signed out' },
    title: { type: "string" },
    description: { type: "string", description: "Who this is and what they can do" },
    apps: { type: "array", items: { type: "string" }, description: "App ids this role uses (empty: all)" },
    home: { ...NULLABLE_STRING, description: 'Where the role lands after sign-in ("/dashboard")' },
    signIn: { ...NULLABLE_STRING, description: 'How to sign in, never credentials: "email + password at /auth/login", "magic link: not automatable"' },
    accountHint: { ...NULLABLE_STRING, description: 'Where a test account comes from, never its password: "prisma/seed.ts creates admin1@example.com"' },
  },
  required: ["id", "title"],
};

const ENVIRONMENT = {
  type: "object",
  properties: {
    id: { type: "string", description: 'Lower-case id ("main", "staging", "production")' },
    title: { type: "string" },
    branch: { type: "string", description: "The git branch it deploys from" },
    production: { type: "boolean", description: "The production environment" },
    url: { ...NULLABLE_STRING, description: "Deployed URL, when the deploy config names one (no credentials in it)" },
  },
  required: ["branch"],
};

const ROUTE = {
  type: "object",
  properties: {
    app: { type: "string", description: "App id" },
    role: { type: "string", description: 'Role id that reaches it ("public" when signed out)' },
    route: { type: "string", description: 'Path ("/settings/profile"; ids as ":id")' },
    title: { type: "string" },
    priority: { type: "integer", minimum: 0, maximum: 100, description: "Higher first: main journeys high, rare settings low" },
  },
  required: ["route", "title"],
};

export function registerSetupMcp(mcp: McpRegistry, setup: SetupServiceImpl): void {
  mcp.tool({
    name: "submit_setup",
    title: "Submit the project setup",
    description:
      "Project setup (init) tasks only: hand what you found in the repo to the owner, who reviews it on the setup page. Roles (public plus the signed-in roles), environments (branches), the routes per role worth exploring, notes for every agent, and whether the app's data is production data. Never credentials: say where test accounts come from instead. Fix what it reports and submit again.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "A few sentences: what the app is, how sign-in works, what you could not find out" },
        roles: { type: "array", items: ROLE },
        environments: { type: "array", items: ENVIRONMENT },
        routes: { type: "array", items: ROUTE },
        notes: { type: "array", items: { type: "string" }, description: "Things every agent working on this project should know (one or two sentences each)" },
        productionData: { type: "boolean", description: "True when running the app locally reads and writes production data (e.g. the .env points at the live database)" },
        task_id: { type: "string", description: "Your task id; defaults to the task you are running in" },
      },
      required: ["summary", "roles", "environments", "routes", "notes", "productionData"],
    },
    annotations: { idempotentHint: true },
    async handler(args, mc): Promise<McpToolResult> {
      try {
        const task = mc.task(args.task_id);
        if (!task) throw new Error("No task: pass task_id (your project setup task's id).");
        const { task_id: _taskId, ...proposal } = args;
        const saved = setup.submitProposal(task.id, proposal as unknown as SetupProposalInput);
        const p = saved.proposal;
        const counts = p ? `${p.roles.length} roles, ${p.environments.length} environments, ${p.routes.length} routes, ${p.notes.length} notes` : "";
        return {
          content: [{ type: "text", text: `Submitted (${counts}). The owner reviews it on the setup page. End your turn with a short summary; change nothing in the repo.` }],
          structuredContent: { state: saved.state, proposal: p as unknown as Record<string, unknown> },
        };
      } catch (error) {
        return { content: [{ type: "text", text: errorText(error) }], isError: true };
      }
    },
  });
}
