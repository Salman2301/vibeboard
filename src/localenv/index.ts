// The local environment module: LocalEnvServiceImpl on ctx.services.localEnv (Docker status, the detected and
// configured stack, up/down/seed/logs of the project's backing services, "Set up with AI"), its owner-only HTTP
// routes, and localEnvSummary() for other modules (the Sign-ins card's auto-seed asks whether a stack exists).
import type { Ctx, Module } from "../core/context.ts";
import type { VibeBoardConfig } from "../shared/config.ts";
import type { LocalEnvSummary } from "../shared/localenv.ts";
import type { Id } from "../shared/types.ts";
import { registerDbRoutes } from "./db-routes.ts";
import { registerLocalEnvRoutes } from "./routes.ts";
import { registerStackRoutes } from "./stack-routes.ts";
import { LocalEnvServiceImpl } from "./service.ts";

export const module: Module = {
  name: "localenv",
  init(ctx, router) {
    const localEnv = new LocalEnvServiceImpl(ctx);
    ctx.services.localEnv = localEnv;
    registerLocalEnvRoutes(router, localEnv);
    registerStackRoutes(router, localEnv);
    registerDbRoutes(router, localEnv);
    started = localEnv;
  },

  // The stack is polled every 30 s while somebody watches it (the web app's chip fetches it).
  start() {
    timer = setInterval(() => void started?.poll().catch(() => {}), 30_000);
    timer.unref();
  },

  stop() {
    if (timer) clearInterval(timer);
    timer = null;
  },
};

let started: LocalEnvServiceImpl | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

/** The project's local environment in short (null when the module is not loaded or the project is unknown). */
export function localEnvSummary(ctx: Ctx, projectId: Id): LocalEnvSummary | null {
  try {
    return ctx.services.localEnv?.summary(projectId) ?? null;
  } catch (error) {
    ctx.log.warn("localenv: could not read the local environment", { projectId, error: String(error) });
    return null;
  }
}

/** What the runner merges into a capture's dev servers and flows: {} unless the local environment is in use. */
export function localEnvForCapture(ctx: Ctx, projectId: Id, config: VibeBoardConfig): Record<string, string> {
  try {
    return ctx.services.localEnv?.captureEnv(projectId, config) ?? {};
  } catch (error) {
    ctx.log.warn("localenv: could not read the local environment for a capture", { projectId, error: String(error) });
    return {};
  }
}

export { LocalEnvServiceImpl } from "./service.ts";
export { detectStack } from "./detect.ts";
export { dockerStatus } from "./docker.ts";
